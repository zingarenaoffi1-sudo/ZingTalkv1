#!/usr/bin/env node
/**
 * ZingTalk Multi-IP Matrix Cloud Load-Test Runner (GitHub Actions / CLI)
 *
 * Pro SRE features:
 * - Multi-IP GitHub Actions Matrix support (1 to 20 concurrent ubuntu-latest runners)
 * - Dynamic owned-server support via `LOAD_TEST_ALLOWED_HOSTS` secret (comma-separated hosts)
 *   so you can test new servers safely without editing code or exposing arbitrary targets
 * - Safe ceiling: up to 200,000 total requests across rolling waves & runners
 *   (strictly capped & host-restricted to prevent GitHub AUP / DDoS abuse)
 * - Scenario profiles (`TEST_MODE`: `full`, `login_only`, `ramp_stress`)
 * - Auto-abort circuit breaker (`MAX_ERROR_PCT`: stops waves if failure rate spikes)
 * - Rich latency percentiles (Avg, P50, P95, P99), throughput (req/s), & JSON report output
 * - Zero Firestore writes & zero fake lifetime users via `ephemeralLoadTest: true`
 */

const fs = require('fs');

const MAX_TOTAL_REQUESTS = 200000;
const MAX_MATRIX_RUNNERS = 20;
const MAX_RATE_PER_SEC = 5000;
const MAX_BATCH_SIZE = 2000;
const MAX_HOLD_SECONDS = 120;

const VALID_TEST_MODES = Object.freeze(['full', 'login_only', 'ramp_stress']);

const DEFAULT_ALLOWED_HOSTS = Object.freeze([
    'zingtalk.duckdns.org',
    'localhost',
    '127.0.0.1'
]);

function parsePositiveInt(raw, fallback, min, max) {
    const n = parseInt(String(raw ?? ''), 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
}

function normalizeTestMode(raw) {
    const clean = String(raw || 'full').trim().toLowerCase();
    return VALID_TEST_MODES.includes(clean) ? clean : 'full';
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(sortedNums, p) {
    if (!sortedNums.length) return 0;
    const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
    return Math.round(sortedNums[idx]);
}

function computeLatencyStats(latenciesMs = []) {
    if (!latenciesMs.length) {
        return { minMs: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
    }
    const sorted = [...latenciesMs].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    return {
        minMs: Math.round(sorted[0]),
        avgMs: Math.round(sum / sorted.length),
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        p99Ms: percentile(sorted, 99),
        maxMs: Math.round(sorted[sorted.length - 1])
    };
}

function getAllowedHosts(extraHostsEnv = process.env.LOAD_TEST_ALLOWED_HOSTS) {
    const allowed = new Set(DEFAULT_ALLOWED_HOSTS);
    if (extraHostsEnv && typeof extraHostsEnv === 'string') {
        for (const item of extraHostsEnv.split(',')) {
            const raw = item.trim().toLowerCase();
            if (!raw) continue;
            // Accept either bare hostnames ("new.example.com") or full URLs ("https://new.example.com")
            let host = raw;
            if (raw.includes('://')) {
                try {
                    host = new URL(raw).hostname.toLowerCase();
                } catch (_) {
                    continue;
                }
            } else {
                host = raw.split('/')[0].split(':')[0].trim();
            }
            if (host && host !== '*') {
                allowed.add(host);
            }
        }
    }
    return allowed;
}

function isTargetAllowed(targetUrl, extraHostsEnv = process.env.LOAD_TEST_ALLOWED_HOSTS) {
    try {
        const parsed = new URL(String(targetUrl || '').trim());
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return false;
        }
        const host = parsed.hostname.toLowerCase();
        return getAllowedHosts(extraHostsEnv).has(host);
    } catch (_) {
        return false;
    }
}

function computeMatrixRunnerShare({ totalRequests = 1000, matrixRunners = 1, runnerIndex = 1 } = {}) {
    const safeTotal = parsePositiveInt(totalRequests, 1000, 2, MAX_TOTAL_REQUESTS);
    const safeRunners = parsePositiveInt(matrixRunners, 1, 1, MAX_MATRIX_RUNNERS);
    const safeIndex = parsePositiveInt(runnerIndex, 1, 1, safeRunners);

    const baseShare = Math.floor(safeTotal / safeRunners);
    const remainder = safeTotal % safeRunners;
    const count = baseShare + (safeIndex <= remainder ? 1 : 0);

    let indexOffset = 0;
    for (let r = 1; r < safeIndex; r++) {
        indexOffset += baseShare + (r <= remainder ? 1 : 0);
    }

    return {
        totalRequests: safeTotal,
        matrixRunners: safeRunners,
        runnerIndex: safeIndex,
        count,
        indexOffset
    };
}

function getWaveRateForStep({ waveNumber = 1, waveCount = 1, baseRatePerSec = 1000, testMode = 'full' } = {}) {
    const safeRate = parsePositiveInt(baseRatePerSec, 1000, 1, MAX_RATE_PER_SEC);
    if (normalizeTestMode(testMode) !== 'ramp_stress' || waveCount <= 1) {
        return safeRate;
    }
    // Progressive ramp from 25% -> 100% across waves to pinpoint server breaking point
    const progress = (Math.max(1, waveNumber) - 1) / Math.max(1, waveCount - 1);
    const factor = 0.25 + (0.75 * Math.min(1, progress));
    return Math.max(1, Math.round(safeRate * factor));
}

function shouldTripCircuitBreaker({
    attempted = 0,
    failures = 0,
    maxErrorPct = 0,
    minSamples = 100
} = {}) {
    const threshold = Number(maxErrorPct);
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold >= 100) {
        return false;
    }
    if (attempted < minSamples) return false;
    const errorPct = (failures / attempted) * 100;
    return errorPct >= threshold;
}

function computeLoadWavePlan({
    totalRequests = 1000,
    ratePerSec = 1000,
    batchSize = 1000,
    startIndexOffset = 0
} = {}) {
    const safeTotal = parsePositiveInt(totalRequests, 1000, 1, MAX_TOTAL_REQUESTS);
    const safeRate = parsePositiveInt(ratePerSec, 1000, 1, MAX_RATE_PER_SEC);
    const safeBatch = parsePositiveInt(batchSize, 1000, 10, MAX_BATCH_SIZE);
    const safeOffset = Math.max(0, parseInt(String(startIndexOffset ?? 0), 10) || 0);

    const waves = [];
    let remaining = safeTotal;
    let indexOffset = safeOffset;
    while (remaining > 0) {
        const count = Math.min(remaining, safeBatch);
        waves.push({
            waveNumber: waves.length + 1,
            count,
            startIndex: indexOffset
        });
        remaining -= count;
        indexOffset += count;
    }

    return {
        totalRequests: safeTotal,
        ratePerSec: safeRate,
        batchSize: safeBatch,
        waveCount: waves.length,
        waves
    };
}

async function runWave({
    ioClient,
    wave,
    ratePerSec,
    holdSeconds,
    testCalls,
    targetUrl,
    extraHeaders,
    runnerIndex,
    globalCounters
}) {
    const io = ioClient || require('socket.io-client').io;
    const spawnClient = (index) => new Promise((resolve) => {
        const startedAt = Date.now();
        let settled = false;
        const finish = (record) => {
            if (settled) return;
            settled = true;
            resolve(record);
        };

        const sock = io(targetUrl, {
            transports: ['websocket'],
            reconnection: false,
            timeout: 15000,
            extraHeaders
        });

        const record = { index, socket: sock, uid: null, ok: false };

        const failTimer = setTimeout(() => {
            globalCounters.connectFailures++;
            try { sock.disconnect(); } catch (_) {}
            finish(record);
        }, 16000);

        sock.on('connect', () => {
            sock.emit('login_user', {
                name: `LoadTest_R${runnerIndex}_${index + 1}`,
                isGuest: true,
                isAnonymous: true,
                isNativeApp: false,
                platform: 'Web Browser',
                ephemeralLoadTest: true,
                contacts: []
            });
        });

        sock.on('user_data', (payload) => {
            if (payload && payload.uid) {
                clearTimeout(failTimer);
                record.uid = String(payload.uid);
                record.ok = true;
                globalCounters.loginSuccessCount++;
                globalCounters.loginLatenciesMs.push(Date.now() - startedAt);
                finish(record);
            }
        });

        sock.on('connect_error', () => {
            clearTimeout(failTimer);
            globalCounters.connectFailures++;
            finish(record);
        });

        sock.on('receive_message', () => {
            globalCounters.chatsDelivered++;
        });

        sock.on('incoming_call', (callData) => {
            if (callData && callData.callerUid) {
                sock.emit('call_response', { targetUid: callData.callerUid, status: 'accepted' });
            }
        });

        sock.on('webrtc_offer_received', (offerData) => {
            const peerUid = offerData && (offerData.senderUid || offerData.callerUid);
            if (peerUid) {
                sock.emit('webrtc_answer', {
                    targetUid: peerUid,
                    answer: { type: 'answer', sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=ZingTalkLoadTest\r\nt=0 0\r\n' }
                });
            }
        });

        sock.on('webrtc_answer_received', () => {
            globalCounters.callsCompleted++;
        });
    });

    const tickMs = 50;
    const perTick = Math.max(1, Math.ceil((ratePerSec * tickMs) / 1000));
    const pending = [];

    console.log(`[Runner ${runnerIndex} | Wave ${wave.waveNumber}] Dispatching ${wave.count} sockets at ~${ratePerSec} req/s...`);
    const dispatchStart = Date.now();
    for (let i = 0; i < wave.count; i += perTick) {
        const chunkEnd = Math.min(wave.count, i + perTick);
        for (let j = i; j < chunkEnd; j++) {
            pending.push(spawnClient(wave.startIndex + j));
        }
        if (chunkEnd < wave.count) {
            await sleep(tickMs);
        }
    }
    const dispatchElapsed = Math.max(1, Date.now() - dispatchStart);
    globalCounters.totalDispatchMs += dispatchElapsed;
    console.log(`[Runner ${runnerIndex} | Wave ${wave.waveNumber}] Dispatched ${wave.count} requests in ${dispatchElapsed}ms. Waiting for acknowledgements...`);

    const settledClients = await Promise.all(pending);
    globalCounters.dispatchedCount += wave.count;
    const activeClients = settledClients.filter((c) => c.ok && c.uid);

    if (testCalls && activeClients.length >= 2) {
        const pairCount = Math.floor(activeClients.length / 2);
        globalCounters.totalPairsAttempted += pairCount;
        for (let p = 0; p < pairCount; p++) {
            const caller = activeClients[p * 2];
            const callee = activeClients[p * 2 + 1];

            caller.socket.once('call_response_received', (res) => {
                if (res && res.status === 'accepted') {
                    caller.socket.emit('webrtc_offer', {
                        targetUid: callee.uid,
                        callType: 'video',
                        offer: { type: 'offer', sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=ZingTalkLoadTest\r\nt=0 0\r\n' }
                    });
                }
            });

            caller.socket.emit('send_message', {
                senderUid: caller.uid,
                senderName: `LoadTest_R${runnerIndex}_${caller.index + 1}`,
                receiverUid: callee.uid,
                targetUid: callee.uid,
                text: 'Load test ping',
                timestamp: '00:00',
                id: `lt_r${runnerIndex}_${p}_${Date.now()}`
            });

            caller.socket.emit('initiate_call', {
                callerUid: caller.uid,
                targetUid: callee.uid,
                callerName: `LoadTest_R${runnerIndex}_${caller.index + 1}`,
                type: 'video'
            });

            if ((p + 1) % 50 === 0) await sleep(20);
        }
    }

    if (holdSeconds > 0 && activeClients.length > 0) {
        console.log(`[Runner ${runnerIndex} | Wave ${wave.waveNumber}] Holding ${activeClients.length} live connections for ${holdSeconds}s...`);
        await sleep(holdSeconds * 1000);
    }

    for (const c of settledClients) {
        try {
            if (c.socket && c.socket.connected && c.uid) {
                c.socket.emit('webrtc_end_call', { targetUid: c.uid });
            }
            if (c.socket) c.socket.disconnect();
        } catch (_) {}
    }
    await sleep(300);
}

async function main() {
    const targetUrl = String(process.env.TARGET_URL || 'https://zingtalk.duckdns.org').trim().replace(/\/+$/, '');
    const loadTestSecret = String(process.env.LOAD_TEST_SECRET || process.env.LOAD_TEST_TOKEN || '').trim();
    const summaryFile = String(process.env.RUNNER_SUMMARY_FILE || '').trim();

    if (!isTargetAllowed(targetUrl)) {
        const allowedList = Array.from(getAllowedHosts()).join(', ');
        console.error(`[LoadTest Blocked] Target URL "${targetUrl}" is not in allowed hosts (${allowedList}).`);
        console.error('[LoadTest Blocked] Add your new owned server hostname to GitHub Secret LOAD_TEST_ALLOWED_HOSTS (comma-separated).');
        process.exit(1);
    }

    const share = computeMatrixRunnerShare({
        totalRequests: process.env.LOAD_USERS ?? 1000,
        matrixRunners: process.env.MATRIX_RUNNERS ?? 1,
        runnerIndex: process.env.RUNNER_INDEX ?? 1
    });

    if (share.count < 1) {
        console.log(`[Runner ${share.runnerIndex}/${share.matrixRunners}] Assigned 0 requests; skipping.`);
        return;
    }

    const testMode = normalizeTestMode(process.env.TEST_MODE || 'full');
    const explicitTestCalls = process.env.TEST_CALLS;
    const testCalls = testMode === 'login_only'
        ? false
        : String(explicitTestCalls ?? 'true').toLowerCase() !== 'false';
    const maxErrorPct = parsePositiveInt(process.env.MAX_ERROR_PCT, 0, 0, 99);

    const plan = computeLoadWavePlan({
        totalRequests: share.count,
        ratePerSec: process.env.RAMP_RATE ?? 1000,
        batchSize: process.env.BATCH_SIZE ?? 1000,
        startIndexOffset: share.indexOffset
    });
    const holdSeconds = parsePositiveInt(process.env.HOLD_SECONDS, 15, 1, MAX_HOLD_SECONDS);

    const extraHeaders = {
        'User-Agent': `ZingTalk-LoadTest/4.0 (MatrixRunner ${share.runnerIndex}/${share.matrixRunners}; ${testMode})`
    };
    if (loadTestSecret) {
        extraHeaders['X-Load-Test-Secret'] = loadTestSecret;
    }

    console.log('==============================================================');
    console.log('  ZingTalk Pro Matrix Load Test (1k - 200k | 1-20 IPs)');
    console.log('==============================================================');
    console.log(`  Target Server      : ${targetUrl}`);
    console.log(`  Matrix Runner      : ${share.runnerIndex} / ${share.matrixRunners} (own public IP)`);
    console.log(`  Scenario Profile   : ${testMode}${testCalls ? ' (login + chat + call)' : ' (login only)'}`);
    console.log(`  Global Total       : ${share.totalRequests} (Max allowed: ${MAX_TOTAL_REQUESTS.toLocaleString('en-US')})`);
    console.log(`  This Runner Share  : ${plan.totalRequests} (${plan.waveCount} wave${plan.waveCount === 1 ? '' : 's'})`);
    console.log(`  Dispatch Speed     : ${plan.ratePerSec} req/sec peak per runner`);
    console.log(`  Wave Concurrency   : ${plan.batchSize} concurrent sockets/wave`);
    console.log(`  Hold Per Wave      : ${holdSeconds}s`);
    console.log(`  Circuit Breaker    : ${maxErrorPct > 0 ? `Auto-stop at >=${maxErrorPct}% errors` : 'Disabled'}`);
    console.log(`  X-Load-Test-Secret : ${loadTestSecret ? 'Configured (Header attached)' : 'Not set (optional)'}`);
    console.log('==============================================================\n');

    const globalCounters = {
        loginLatenciesMs: [],
        connectFailures: 0,
        loginSuccessCount: 0,
        callsCompleted: 0,
        chatsDelivered: 0,
        totalPairsAttempted: 0,
        dispatchedCount: 0,
        totalDispatchMs: 0,
        wavesCompleted: 0,
        circuitBreakerTripped: false
    };

    const runStartedAt = Date.now();
    for (const wave of plan.waves) {
        const waveRate = getWaveRateForStep({
            waveNumber: wave.waveNumber,
            waveCount: plan.waveCount,
            baseRatePerSec: plan.ratePerSec,
            testMode
        });

        await runWave({
            wave,
            ratePerSec: waveRate,
            holdSeconds,
            testCalls,
            targetUrl,
            extraHeaders,
            runnerIndex: share.runnerIndex,
            globalCounters
        });
        globalCounters.wavesCompleted++;

        if (shouldTripCircuitBreaker({
            attempted: globalCounters.dispatchedCount,
            failures: globalCounters.connectFailures,
            maxErrorPct
        })) {
            globalCounters.circuitBreakerTripped = true;
            console.warn(`[Runner ${share.runnerIndex}] CIRCUIT BREAKER TRIPPED after wave ${wave.waveNumber}: error rate exceeded ${maxErrorPct}%. Stopping remaining waves to protect server.`);
            break;
        }
    }

    const totalDurationSec = Math.max(0.1, (Date.now() - runStartedAt) / 1000);
    const latency = computeLatencyStats(globalCounters.loginLatenciesMs);
    const dispatched = globalCounters.dispatchedCount;
    const effectiveRps = Math.round(dispatched / Math.max(0.1, globalCounters.totalDispatchMs / 1000));
    const successRatePct = dispatched > 0
        ? Math.round((globalCounters.loginSuccessCount / dispatched) * 100)
        : 0;

    const summary = {
        runnerIndex: share.runnerIndex,
        matrixRunners: share.matrixRunners,
        testMode,
        targetUrl,
        assigned: plan.totalRequests,
        dispatched,
        wavesCompleted: globalCounters.wavesCompleted,
        totalWaves: plan.waveCount,
        loginSuccessCount: globalCounters.loginSuccessCount,
        connectFailures: globalCounters.connectFailures,
        successRatePct,
        effectiveRps,
        durationSec: Math.round(totalDurationSec * 10) / 10,
        minLatencyMs: latency.minMs,
        avgLatencyMs: latency.avgMs,
        p50LatencyMs: latency.p50Ms,
        p95LatencyMs: latency.p95Ms,
        p99LatencyMs: latency.p99Ms,
        maxLatencyMs: latency.maxMs,
        chatsDelivered: globalCounters.chatsDelivered,
        callsCompleted: globalCounters.callsCompleted,
        totalPairsAttempted: globalCounters.totalPairsAttempted,
        circuitBreakerTripped: globalCounters.circuitBreakerTripped
    };

    if (summaryFile) {
        try {
            fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2), 'utf8');
        } catch (err) {
            console.warn('[LoadTest] Could not write summary file:', err.message);
        }
    }

    console.log('\n==============================================================');
    console.log(`  ZingTalk Load Test Report (Runner ${share.runnerIndex}/${share.matrixRunners})`);
    console.log('==============================================================');
    console.log(`  Scenario Profile    : ${testMode}`);
    console.log(`  Dispatched / Target : ${dispatched} / ${plan.totalRequests} (${globalCounters.wavesCompleted}/${plan.waveCount} waves)`);
    console.log(`  Guest Logins OK     : ${globalCounters.loginSuccessCount} (${successRatePct}%)`);
    console.log(`  Failures / Timeouts : ${globalCounters.connectFailures}`);
    console.log(`  Effective Dispatch  : ~${effectiveRps} req/s`);
    console.log(`  Latency (ms)        : min=${latency.minMs} avg=${latency.avgMs} p50=${latency.p50Ms} p95=${latency.p95Ms} p99=${latency.p99Ms} max=${latency.maxMs}`);
    if (testCalls) {
        console.log(`  Chats Delivered     : ${globalCounters.chatsDelivered}`);
        console.log(`  Call Handshakes OK  : ${globalCounters.callsCompleted} / ${globalCounters.totalPairsAttempted} pairs`);
    }
    if (globalCounters.circuitBreakerTripped) {
        console.log(`  Circuit Breaker     : TRIPPED (>=${maxErrorPct}% errors)`);
    }
    console.log(`  Verdict             : ${successRatePct >= 95 ? 'PASS - Server handled load cleanly!' : 'DEGRADED - Server approaching capacity limit'}`);
    console.log('==============================================================');

    if (successRatePct < 80) {
        process.exit(1);
    }
}

if (require.main === module) {
    main().catch((err) => {
        console.error('[LoadTest Error]:', err);
        process.exit(1);
    });
}

module.exports = {
    MAX_TOTAL_REQUESTS,
    MAX_MATRIX_RUNNERS,
    DEFAULT_ALLOWED_HOSTS,
    VALID_TEST_MODES,
    parsePositiveInt,
    normalizeTestMode,
    computeLatencyStats,
    getAllowedHosts,
    isTargetAllowed,
    computeMatrixRunnerShare,
    getWaveRateForStep,
    shouldTripCircuitBreaker,
    computeLoadWavePlan
};
