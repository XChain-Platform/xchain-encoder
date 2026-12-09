/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************
 *
 * XChain Encoder - API
 *
 * This file parses in environmental variables and starts up the encoder instance
 *
 ********************************************************************/

const dotenv = require('dotenv')
dotenv.config({ quiet: true })
const config = require('./common/config')

// Patch console before boot logs so operator notices and validation failures
// are levelled and timestamped before observability is installed.
const { patchConsole, getLogger } = require('./observability');
patchConsole({
    service: 'xchain-encoder',
    version: require('../package.json').version,
    network: config.NETWORK
});

// Install the crash handlers before the singleton encoder below is built, so its
// boot throws (unknown NETWORK, consensus-pin mismatch) leave a CRASH record.
// Entry point only: a test that requires this file must not get them.
const { installCrashHandlers } = require('./server/crash_handlers')
if (require.main === module) installCrashHandlers()

const bitcoin = require('bitcoinjs-lib');
const express = require('express');
const bodyParser = require('body-parser');
const helmet = require('helmet');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs'); const path = require('path');
const rateLimit = require('express-rate-limit');
const { limitedHandler } = require('./server/rate_limit_log.js')
const XChainEncoder  = require('./XChainEncoder');
const jsonRouter = require('express-json-rpc-router')
const concurrencyGate = require('./server/concurrency_gate.js')
const { isProbe, isSpecRequest } = require('./server/probe_request.js')
const { rateLimitClientKey, requestResourceScope } = require('./server/request_resources.js')

// Bound batch fan-out before dispatch because the rate limiter counts a batch as one request.
// Refuse malformed or id-less entries because the router does not await notifications, which
// would let encoder work escape the concurrency slot. Exported for unit testing.
function makeRpcBatchGuard(maxBatch){
    return (req, res, next) => {
        if (Array.isArray(req.body) && req.body.length > maxBatch){
            return res.status(400).json({
                jsonrpc: '2.0', id: null,
                error: { code: -32600, message: 'Batch too large (max ' + maxBatch + ' requests per call)' }
            })
        }
        // Verify every batch entry is an object with an id (== null matches the router's isNil, so id 0 and "" pass)
        if (Array.isArray(req.body) && req.body.some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry) || entry.id == null)){
            return res.status(400).json({
                jsonrpc: '2.0', id: null,
                error: { code: -32600, message: 'Batch entries must be objects carrying an id (notifications are not supported in batches)' }
            })
        }
        next()
    }
}
const { assertSingleInstance, acquireInstanceLock, releaseLockOnSignals } = require('./server/single_instance_guard')
const { parseCorsOrigin } = require('./server/cors_origin')
const { jsonErrorHandler } = require('./server/json_error_handler')
const { installGateMetrics } = require('./server/gate_metrics')
const { version: ENCODER_VERSION } = require('../package.json')
const { installObservability } = require('./observability');   // default-off /metrics + structured log shim
const { resolveApiPort, listenOrCrash } = require('./server/api_listen')

const NETWORK = config.NETWORK_RAW
const NODE_URL = config.NODE_URL
const NODE_PORT = config.NODE_PORT
const NODE_USER = config.NODE_USER
const NODE_PASSWORD = config.NODE_PASSWORD
const UTXO_TRACKER_URL = config.UTXO_TRACKER_URL
const UTXO_TRACKER_API_PORT = config.UTXO_TRACKER_API_PORT
const ENCODER_API_PORT = config.ENCODER_API_PORT
// Absolute fee-rate cap in sat/kB; only a positive value caps, anything else leaves it off.
const _maxFeeRateKb = parseInt(config.MAX_FEE_RATE_KB, 10)
const MAX_FEE_RATE_KB = (Number.isFinite(_maxFeeRateKb) && _maxFeeRateKb > 0) ? _maxFeeRateKb : null
// Cap caller-supplied fees at a multiple of estimatesmartfee(1) so inputs cannot
// be drained into miner fees. Zero disables the cap; invalid or unset values keep
// the fail-safe encoder default (DEFAULT_MAX_FEE_RATE_MULTIPLIER).
const _maxFeeRateMultiplier = parseFloat(config.MAX_FEE_RATE_MULTIPLIER)
const MAX_FEE_RATE_MULTIPLIER = (Number.isFinite(_maxFeeRateMultiplier) && _maxFeeRateMultiplier >= 0) ? _maxFeeRateMultiplier : undefined
// Name a set-but-refused fee cap at boot, since the fallback above is otherwise silent.
if (config.MAX_FEE_RATE_KB && MAX_FEE_RATE_KB === null && _maxFeeRateKb !== 0) {
    console.warn('WARNING: MAX_FEE_RATE_KB=' + config.MAX_FEE_RATE_KB + ' is not a positive sat/kB rate; the absolute fee-rate cap stays off.')
}
if (config.MAX_FEE_RATE_MULTIPLIER && MAX_FEE_RATE_MULTIPLIER === undefined) {
    console.warn('WARNING: MAX_FEE_RATE_MULTIPLIER=' + config.MAX_FEE_RATE_MULTIPLIER + ' is not a number >= 0; the default multiplier applies.')
}
// Refuse create_tx UTXO selection when the tracker's per-response `sync` lag
// exceeds this ceiling. Invalid or unset values keep the encoder's fail-safe
// DEFAULT_MAX_UTXO_TRACKER_LAG_BLOCKS via the undefined fallback.
const _utxoTrackerMaxLagBlocks = parseInt(config.UTXO_TRACKER_MAX_LAG_BLOCKS, 10)
const UTXO_TRACKER_MAX_LAG_BLOCKS = Number.isFinite(_utxoTrackerMaxLagBlocks) ? _utxoTrackerMaxLagBlocks : undefined
// Operator floor on every value output the encoder authors; it only raises the floor
// above the coin dust threshold and relay-policy soft-dust floor (see XChainEncoder).
const _dustAmount = parseInt(config.DUST_AMOUNT, 10)
const DUST_AMOUNT = (Number.isFinite(_dustAmount) && _dustAmount > 0) ? _dustAmount : undefined
const API_KEY = config.API_KEY
const CORS_ORIGIN = config.CORS_ORIGIN

// Constant-time API-key comparison. A plain `!==` short-circuits at the first
// mismatching byte, leaking the key through response-time differences;
// timingSafeEqual needs equal-length buffers, so length is guarded first.
function keyEquals(provided, expected){
    const a = Buffer.from(String(provided == null ? '' : provided))
    const b = Buffer.from(String(expected == null ? '' : expected))
    if (a.length !== b.length) return false
    return crypto.timingSafeEqual(a, b)
}

// API key authentication is OPTIONAL (see README.md; default: disabled).
// When API_KEY is unset the encoder runs open; setting it opts into x-api-key enforcement.
if (!API_KEY) {
    console.warn('NOTICE: API_KEY not set. Encoder API authentication is DISABLED (open access).')
}

const encoder = new XChainEncoder(NETWORK, NODE_URL, NODE_PORT, NODE_USER, NODE_PASSWORD, UTXO_TRACKER_URL, UTXO_TRACKER_API_PORT, MAX_FEE_RATE_KB, MAX_FEE_RATE_MULTIPLIER, UTXO_TRACKER_MAX_LAG_BLOCKS, DUST_AMOUNT, config.UTXO_TRACKER_PROFILE, config.CREATE_TX_DEADLINE_MS);

const app = express();

// Trust loopback/private proxies by default so per-IP limits recover proxied clients
// without accepting public X-Forwarded-For spoofing. ENCODER_TRUST_PROXY supports
// false, a hop count, or an Express address/CIDR list for other topologies.
let trustProxy = config.ENCODER_TRUST_PROXY || 'loopback, uniquelocal';
if (trustProxy === 'true')       trustProxy = true;
else if (trustProxy === 'false') trustProxy = false;
else if (/^\d+$/.test(trustProxy)) trustProxy = parseInt(trustProxy, 10);
app.set('trust proxy', trustProxy);

// Keep caller identity and buffered PSBT bytes attached to the request until its
// response is written, the connection closes, or the write deadline ends it.
app.use(requestResourceScope)

app.use(helmet());

// parseCorsOrigin enforces per-origin allowlists. Mount CORS before authentication
// and shedding so unauthenticated preflights and 401/429 responses carry browser-readable
// headers; preflights do no upstream work. Ordering is pinned by the CORS tests.
app.use(cors({ origin: parseCorsOrigin(CORS_ORIGIN) }));

// API key authentication (only enforced when API_KEY is configured).
if (API_KEY) {
    app.use((req, res, next) => {
        // The machine-readable spec stays public even on keyed deploys, for every
        // request shape Express routes to it (HEAD, any case, a trailing slash).
        if (isSpecRequest(req)) return next()
        const key = req.headers['x-api-key']
        if (!keyEquals(key, API_KEY)) {
            return res.status(401).json({
                jsonrpc: '2.0', id: null,
                error: { code: -32001, message: 'Unauthorized' }
            })
        }
        next()
    })
}

const ENCODER_RATE_LIMIT_WINDOW_MS = 60 * 1000
const ENCODER_RATE_LIMIT_RPM = parseInt(config.ENCODER_RATE_LIMIT_RPM, 10) || 60
const limiter = rateLimit({
    windowMs: ENCODER_RATE_LIMIT_WINDOW_MS,
    limit: ENCODER_RATE_LIMIT_RPM,
    keyGenerator: rateLimitClientKey,
    standardHeaders: true,
    legacyHeaders: false,
    // Counts refusals instead of logging one line per request; see
    // src/server/rate_limit_log.js.
    handler: limitedHandler({
        service: 'Encoder',
        name: 'app-wide',
        envVar: 'ENCODER_RATE_LIMIT_RPM',
        limit: ENCODER_RATE_LIMIT_RPM,
        windowMs: ENCODER_RATE_LIMIT_WINDOW_MS,
        message: { jsonrpc: '2.0', id: null, error: { code: -32029, message: 'Too many requests' } }
    })
})
app.use(limiter)

// The 3 MB outer bound admits maximum envelope and broadcast encodings; method
// validators remain the precise gates. Parse after authentication/limiting but before
// concurrency gates so refused or slow uploads consume no slot; the batch guard needs the body.
app.use(bodyParser.json({ limit: '3mb' }));

// Bound cross-IP upstream fan-out and shed excess immediately; the batch guard separately
// bounds fan-out within a request. ENCODER_MAX_CONCURRENT_REQUESTS overrides; zero disables.
// Readiness and spec routes use a small probe reserve, not an uncapped exemption.
const BUSY_BODY = { jsonrpc: '2.0', id: null, error: { code: -32029, message: 'Server busy, retry shortly' } }

const probeGate = concurrencyGate.createConcurrencyGate({
    limit:      concurrencyGate.resolveLimit(config.ENCODER_MAX_CONCURRENT_PROBES, 16),
    retryAfter: 1,
    skip:       (req) => !isProbe(req),
    body:       BUSY_BODY
})
app.use(probeGate)

const requestGate = concurrencyGate.createConcurrencyGate({
    limit:      concurrencyGate.resolveLimit(config.ENCODER_MAX_CONCURRENT_REQUESTS, 50),
    retryAfter: 1,
    skip:       isProbe,
    body:       BUSY_BODY
})
app.use(requestGate)

// Metrics require METRICS_ENABLED; shipping also requires LOG_SHIP_ENABLED and
// LOG_SHIP_URL. Install after shedding so scrapes share the gates; request timing
// hoists itself to cover routes above. See src/observability/README.md.
const observability = installObservability(app, {
    service: 'xchain-encoder',
    version: ENCODER_VERSION,
    network: NETWORK || ''
});
installGateMetrics(observability, { request: requestGate, probe: probeGate });

// The readiness probe and every JSON-RPC method live beside this file; they
// close over the encoder instance and network built above, so the part hands
// back the controller from a factory rather than a module-level literal.
const jsonRpcController = require('./api/json_rpc_methods.js').createJsonRpcController({ encoder, NETWORK })
if (encoder.consensusNetwork === 'mainnet' && config.ENCODER_MAINNET_PRELAUNCH_OVERRIDE) {
    getLogger().warn('ENCODER_MAINNET_PRELAUNCH_OVERRIDE=' + config.ENCODER_MAINNET_PRELAUNCH_OVERRIDE + ' on a mainnet encoder: the prelaunch refusal is lifted only when it is 1, true, yes or on')
}

// /status returns 200 only when hard dependencies are ready, otherwise 503; it
// calls health() so readiness cannot drift. probeGate.hold keeps its tracker round-trip
// in the reserved slot through completion even if the requesting monitor disconnects.
app.get('/status', probeGate.hold(async (req, res) => {
    // Return halt, mempool, and independently checked tier-mismatch reasons so
    // tracker_synced and unhealthy status remain diagnosable.
    const { tracker_reachable, tracker_synced, tracker_lag, tracker_halted, tracker_mempool_ready, tracker_rate_limited, tracker_unready_cause, node_tier_mismatch, node_tier_checked, maintenance } = await jsonRpcController.health()
    const healthy = tracker_reachable && tracker_synced && !node_tier_mismatch
    // A maintenance window is response context only; an encoder that cannot serve
    // remains 503 so load balancers do not move traffic to it.
    const code = healthy ? 200 : 503
    // Publish the configured lag ceiling used by tracker_synced rather than making
    // status clients mirror a deployment-specific value. Keep JSON-RPC health unchanged.
    const tracker_max_lag_blocks = encoder.maxUtxoTrackerLagBlocks
    // request_gate exposes the global concurrency cap and how many requests it
    // has shed; a climbing shed count is the only outward sign that a
    // distinct-IP stampede is being refused.
    res.status(code).json({ status: healthy ? 'healthy' : 'unhealthy', tracker_reachable, tracker_synced, tracker_lag, tracker_halted, tracker_mempool_ready, tracker_rate_limited, tracker_unready_cause, tracker_max_lag_blocks, node_tier_mismatch, node_tier_checked, maintenance, request_gate: requestGate.getStats(), probe_gate: probeGate.getStats() })
}))

// Machine-readable API spec (OpenRPC 1.3.2). Regenerated by docs/openrpc.build.js;
// test/unit/api/openrpc_coverage.test.js keeps it in lockstep with jsonRpcController.
let openrpcSpec = null
app.get('/openrpc.json', (req, res) => {
    if (!openrpcSpec)
        openrpcSpec = fs.readFileSync(path.join(__dirname, '../docs/openrpc.json'))
    res.set('Cache-Control', 'public, max-age=3600')
    res.type('application/json').send(openrpcSpec)
})

// Cap batch fan-out because the router dispatches elements concurrently while the per-IP
// limiter counts the batch as one request. ENCODER_MAX_RPC_BATCH must run after bodyParser
// and before the router to protect shared node and tracker RPC capacity.
app.use(makeRpcBatchGuard(parseInt(config.ENCODER_MAX_RPC_BATCH, 10) || 20))

// Body-parser leaves req.body undefined without JSON, but the router requires an object.
// Refuse missing parsed bodies as a 400 JSON-RPC error before the root router can throw
// or emit its malformed 200 response; preserve the object fallback for later middleware.
app.use((req, res, next) => req.body !== undefined ? next() : res.status(400).json({
    jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request, Content-Type must be application/json' }
}))
app.use((req, res, next) => { if (req.body === undefined) req.body = {}; next(); });
// Hold one requestGate slot across all awaited batch handlers; the guard refuses id-less
// entries the router would start without awaiting. Otherwise disconnects could free a slot
// while upstream work continues; routes added below this wrapper remain outside the cap.
app.use(requestGate.hold(jsonRouter({methods: jsonRpcController})))
// Keep this the last app.use: a body-parser refusal answers JSON-RPC here, never Express's stack page.
app.use(jsonErrorHandler)


// Start the server only when run directly (node src/api.js). When required by a
// test the controller and app are exported without binding a port.
if (require.main === module) {
  // HARD deploy constraint: exactly one encoder may serve an endpoint because reservation,
  // cancellation, limiter, and gate state are process-local. Refuse replicas > 1 or a held
  // host lock at boot; the already-installed crash handlers record either failure.
  const apiPort = resolveApiPort(ENCODER_API_PORT)
  assertSingleInstance()
  const releaseInstanceLock = acquireInstanceLock()
  process.on('exit', releaseInstanceLock)
  // 'exit' covers only a self-directed exit. `docker stop`/`docker restart`
  // kill this process with SIGTERM, which needs its own release or the lockfile
  // outlives every restart.
  releaseLockOnSignals(releaseInstanceLock)
  listenOrCrash(app, apiPort)
}

module.exports = { app, jsonRpcController, encoder, makeRpcBatchGuard, requestGate, probeGate }
