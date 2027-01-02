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
 * XChain Encoder - JSON-RPC methods
 *
 * The serve-readiness probe and every JSON-RPC method the API dispatches,
 * built by a factory over the encoder instance and network the entry owns.
 *
 ********************************************************************/

const bitcoin = require('bitcoinjs-lib')
const XChainEncoder  = require('../XChainEncoder');
const { readSuggestionContext, nodeMinimumFeePerKb, noEstimateSuggestion } = require('../XChainEncoder/suggested_fee')
const { quotedFeePerVbyte } = require('../XChainEncoder/fee_policy')
const validator = require('../common/validator')
const { HEX_64_RE } = require('../common/validator/constants')
const { upstreamErrorMessage, nodeReasonCode, logErrorOnce, isTransportError } = require('../common/error_sanitize')
const { OperationalError, ParamTypeError, isInvalidParams } = require('../build/errors')
const { getLogger } = require('../observability');
const { version: ENCODER_VERSION } = require('../../package.json')
const { readMaintenanceWindow } = require('../server/maintenance_window')   // operator-declared scheduled outage, reported beside readiness
const { createServeReadiness } = require('./serve_readiness')
const { getTxStatus } = require('./tx_status')
const config = require('../common/config')
const logger = getLogger();
const { psbtToBoundedHex } = require('./psbt_response')
const { withBuildResources } = require('../server/request_resources')
const { awaitTierByDeadline } = require('./tier_deadline')
const { assertPrelaunchAdmitted } = require('./prelaunch_admission')

// Each builder closes one group of methods over the encoder (and, for fees,
// the network name); the factory composes the groups into one controller. The
// method text keeps its entry indentation so the openrpc guard still matches.

// Serve-readiness probe shared by the JSON-RPC health() method and GET /status;
// its fields and gates are documented in src/api/serve_readiness.js.
function buildReadinessMethods({ encoder }) {
const getServeReadiness = createServeReadiness({ encoder, readMaintenanceWindow })

return {
    async ping() {
        return {status:"success", version: ENCODER_VERSION};
    },
    // Probes hard dependencies (UTXO tracker) and returns their reachability /
    // sync state. Unlike ping, a health failure means the encoder cannot serve
    // requests correctly. See getServeReadiness() for the readiness gate,
    // shared with GET /status below.
    async health() {
        return getServeReadiness()
    },
}
}

// The node's rate for one tier in coin per kB, or the chain's default rate when a
// mainnet node answers that it has no estimate. Every other failure still throws.
async function tierFeerate(encoder, NETWORK, tier, targetBlocks) {
    try {
        return await encoder.connector.getFeePerKilobyte(targetBlocks)
    } catch (err) {
        const fallback = noEstimateSuggestion(NETWORK, tier)
        if (fallback === null || !(err && err.noFeeEstimate === true)) throw err
        logErrorOnce(logger, 'No fee estimate from the node, quoting the default rate:', err)
        return fallback / 100000
    }
}

// Fee quoting needs the network name for the per-chain ceilings.
function buildFeeMethods({ encoder, NETWORK }) {
return {
    // Suggested fee tiers (base-unit per vByte: sat/koinu/litoshi) from the node's
    // estimatesmartfee at decreasing confirmation targets: low=slow/cheap (6
    // blocks) … high=next block (1). getFeePerKilobyte returns coin/kB; *1e5
    // converts to base-unit/byte (1e8 base-units per coin ÷ 1000 bytes per kB).
    // Floored at 1 so a tier is never 0, and bounded by the same ceiling a build
    // that names no rate uses. Read-only; no params.
    async estimate_fee() {
        const targets = { low: 6, medium: 3, high: 1 };
        const out = {};
        await assertNodeTierOrRpcError(encoder);
        try {
            const tierNames = Object.keys(targets)
            const firstTier = tierNames[0]
            const firstFeerate = await tierFeerate(encoder, NETWORK, firstTier, targets[firstTier])
            let info
            try {
                info = await encoder.connector.getNetworkInfo()
            } catch (err) {
                if (err && err.operational === true) throw err
                if (isTransportError(err)) {
                    throw new OperationalError('NODE_UNREACHABLE',
                        'Coin node did not answer the fee quote; retry once the node is reachable')
                }
                throw err
            }
            const relayFeePerKb = Number(info && info.relayfee)
            if (!Number.isFinite(relayFeePerKb) || relayFeePerKb <= 0) {
                throw new Error('Node did not report a positive relayfee; fee quote safety cannot be verified')
            }
            const context = await readSuggestionContext(encoder.connector, NETWORK)
            const minFeePerKb = nodeMinimumFeePerKb(NETWORK, relayFeePerKb, context)
            for (const tier of tierNames) {
                const feerate = tier === firstTier ? firstFeerate
                    : await tierFeerate(encoder, NETWORK, tier, targets[tier]); // coin/kB
                const resolved = XChainEncoder.resolveSuggestedFeePerByte({ networkKey: NETWORK,
                    satoshiUnit: 100000000, nodeFeePerBytes: Number(feerate) / 1000, relayFeePerKb, tier, context })
                const perVbyte = quotedFeePerVbyte({ feePerBytes: resolved.feePerBytes, minFeePerKb })
                out[tier] = Math.max(perVbyte, ...Object.values(out));
            }
        } catch (err) {
            // A typed node failure (the node did not answer) keeps its stable
            // -32010 code, so a caller can tell "retry later" from an internal fault.
            if (err && err.operational === true) throw toRpcError(err)
            logErrorOnce(logger, 'Fee estimation error:', err)
            const e = new Error('Fee estimation failed')
            e.code = -32603
            throw e
        }
        return out;
    },
}
}

// Refuse a coin node on the wrong network tier before any fee, build or broadcast work.
// (Inside the build a fee-path throw is swallowed when the caller supplies feePerKb.)
async function assertNodeTierOrRpcError(encoder) {
    try { await encoder.connector.assertNodeTier() } catch (err) { throw toRpcError(err) }
}

// Map a validation or build-path error to its JSON-RPC code: OperationalError to -32010 with its
// xchainCode, an encoder-raised ParamTypeError/ParamRangeError to -32602, and anything
// else (a Node or library TypeError included) to a logged, generic -32603.
// The SDK treats every JSON-RPC body error as final; callers own any retries.
function toRpcError(err) {
    // Forward an operational error's credential-free message and stable code so the wallet and SDK can branch on it
    if (err && err.operational === true) {
        const e = new Error(err.message)
        e.code = -32010
        e.data = Object.assign({}, err.details || {}, { reason: err.xchainCode })
        return e
    }
    // Return a caller-input rejection's own message: fix the params, do not retry
    if (isInvalidParams(err)) {
        const e = new Error(err.message)
        e.code = -32602
        return e
    }
    // Log anything else and send a generic message, so no host:port, stack or RPC credential leaks
    logErrorOnce(logger, 'Encoder error:', err)
    const e = new Error('Internal encoder error')
    e.code = -32603
    return e
}

function assertRpcParamsObject(rawParams) {
    try { validator.assertParamsObject(rawParams) } catch (err) { throw toRpcError(err) }
}

// The build itself; every error class it can raise maps to one JSON-RPC code.
function buildTransactionMethods({ encoder }) {
return {
    async create_tx(rawParams) {
        let params
        try {
            params = validator.validateAll(rawParams, { paymentOutputFloor: encoder.paymentOutputFloor }) // sub-dust payment: -32602
            config.assertMainnetCrossChainOffersOpen(encoder, params)
        } catch (err) {
            // Only a ParamTypeError/ParamRangeError is a caller fault; any other throw is internal (-32603)
            throw toRpcError(err)
        }

        const deadlineAt = Date.now() + encoder.createTxDeadlineMs
        try { await awaitTierByDeadline(encoder.connector.assertNodeTier(), deadlineAt,
            encoder.createTxDeadlineMs) } catch (err) { throw toRpcError(err) }
        let psbt
        try {
            // Previous-transaction copies stay charged until the PSBT holding them is serialized.
            await withBuildResources(async () => {
                psbt = await encoder.createTransactionBy(deadlineAt,
                    params.utxos, params.pubkey, params.customOutputs,
                    params.data, params.rawData, params.fee, params.rbf,
                    params.encoding, params.change, params.p2shHash, params.p2shHex,
                    params.compressedPubKey, params.unconfirmed, params.feePerKb, params.dust,
                    params.feeQuote, params.attachPrevTx, params.compress, params.options)
                await assertPrelaunchAdmitted(encoder, params, psbt && psbt.psbt, deadlineAt)
                psbt["psbt"] = psbtToBoundedHex(psbt["psbt"], 'psbt')
                // TAPROOT envelope: one call returns the {commit, reveal} pair;
                // the caller signs both and broadcasts commit then reveal.
                if (psbt["revealPsbt"]) {
                    psbt["revealPsbt"] = psbtToBoundedHex(psbt["revealPsbt"], 'revealPsbt')
                }
            })
        } catch (err) {
            // Map the fault: a tracker refusal is operational (-32010), a plain node Error a
            // generic -32603; the SDK retries neither body error, so any retry is the caller's
            if (psbt && psbt.reservation) encoder.releaseReservation(psbt.reservation.id)
            if (err && err.code === -32010 && err.data && err.data.reason === 'MAINNET_PRELAUNCH') throw err
            throw toRpcError(err)
        }
        return psbt;
    },
}
}

function buildCancelMethods({ encoder }) {
return {
    // Key-path cancel of an unrevealed TAPROOT envelope commit: rebuilds the
    // sweep PSBT from the wallet's persisted recovery
    // record alone. Params are validated before the node tier gate, then the
    // encoder method repeats its own direct-entry checks (ParamTypeError/
    // ParamRangeError -> -32602, OperationalError -> -32010).
    async create_envelope_cancel_tx(rawParams) {
        assertRpcParamsObject(rawParams)
        try {
            encoder.validateEnvelopeCancelParams(rawParams)
        } catch (err) {
            throw toRpcError(err)
        }
        await assertNodeTierOrRpcError(encoder)
        let result
        try {
            await withBuildResources(async () => {
                result = await encoder.createEnvelopeCancelTransaction(rawParams)
                result.psbt = psbtToBoundedHex(result.psbt, 'psbt')
            })
        } catch (err) {
            if (result && result.reservation) encoder.releaseReservation(result.reservation.id)
            throw toRpcError(err)
        }
        return result
    },
}
}

function buildReleaseMethods({ encoder }) {
return {
    // Hand back the input reservations ONE earlier build took, named by the
    // ticket id that build's result carried. The wallet composes when its send
    // modal opens and abandons most of those builds, and each abandoned one held
    // the address's inputs for the full reservation window, so the next compose
    // on a few-UTXO address reported insufficient funds against its own money.
    // Ownership lives in the ticket (unguessable id plus a per-claim stamp
    // re-checked at release time), so this method can never free another
    // caller's inputs; see XChainEncoder.releaseReservation.
    //
    // Deliberately never an error for an unknown, expired or already-released
    // ticket: a modal-close handler cannot act on a failure, and reporting one
    // would push clients to retry a call that has nothing left to do. found
    // tells them which it was.
    async release_inputs(rawParams) {
        assertRpcParamsObject(rawParams)
        let reservationId
        try {
            reservationId = validator.validateReservationId(rawParams.reservationId)
        } catch (err) {
            throw toRpcError(err)
        }
        try {
            return encoder.releaseReservation(reservationId)
        } catch (err) {
            throw toRpcError(err)
        }
    },
}
}

// The node's answer for a transaction it already holds: RPC -27 (already in
// the chain) or the mempool duplicate wording.
const ALREADY_KNOWN_NODE_CODE = -27
const ALREADY_KNOWN_PATTERN = /already in block ?chain|already known|already in mempool|txn-already/i
function isAlreadyKnown(err) {
    return err.nodeCode === ALREADY_KNOWN_NODE_CODE || ALREADY_KNOWN_PATTERN.test(err.message || '')
}

// Node-facing broadcast; upstream error text is sanitized before it leaves.
function buildBroadcastMethods({ encoder }) {
return {
    async broadcast_tx(rawParams) {
        assertRpcParamsObject(rawParams)
        const txHex = rawParams.tx_hex
        if (!txHex) {
            const e = new Error('Missing required parameter: tx_hex')
            e.code = -32602
            throw e
        }
        // Shed malformed/oversized payloads before the node round-trip; the
        // node would reject them anyway, this just answers with a precise
        // invalid-params reason instead of a node-side parse error.
        let localTxid
        try {
            validator.validateRawTxHex(txHex)
        } catch (err) {
            throw toRpcError(err)
        }
        // A well-formed hex string that does not decode is still the caller's fault: the
        // library's native RangeError is renamed so toRpcError keeps it at -32602
        try {
            localTxid = bitcoin.Transaction.fromHex(txHex).getId()
        } catch {
            throw toRpcError(new ParamTypeError('tx_hex is not a parseable transaction'))
        }

        await assertNodeTierOrRpcError(encoder)
        try {
            const txid = await encoder.connector.sendRawTransaction(txHex)
            return { txid: txid }
        } catch (err) {
            logErrorOnce(logger, `Broadcast error for txid ${localTxid}:`, err)
            const e = new Error(upstreamErrorMessage(err, 'Transaction broadcast failed'))
            if (Number.isInteger(err && err.nodeCode)) {
                e.code = -32010
                const nodeReason = nodeReasonCode(err)
                e.data = {
                    reason: isAlreadyKnown(err) ? 'TX_ALREADY_IN_CHAIN' : 'NODE_REJECTED',
                    node_code: err.nodeCode,
                    ...(nodeReason ? { node_reason: nodeReason } : {})
                }
            } else {
                e.code = -32603
            }
            throw e
        }
    },
}
}
function validateLookupTxid(rawParams) {
    assertRpcParamsObject(rawParams)
    const txid = rawParams.txid
    if (typeof txid === 'string' && HEX_64_RE.test(txid)) return txid
    throw Object.assign(new Error('txid must be a 64-hex-character string'), { code: -32602 })
}
function lookupFailure(err, name) {
    logErrorOnce(logger, `${name} lookup error:`, err); return Object.assign(new Error(upstreamErrorMessage(err, `${name} lookup failed`)), { code: -32603 })
}
// Transaction and UTXO lookups; upstream error text is sanitized before it leaves.
function buildUtxoMethods({ encoder }) {
return {
    async get_tx_status(rawParams) {
        const txid = validateLookupTxid(rawParams)
        try { return await getTxStatus(encoder, txid) } catch (err) { throw lookupFailure(err, 'Transaction status') }
    },
    async get_tx_block(rawParams) {
        const txid = validateLookupTxid(rawParams)
        try { return await encoder.utxoTrackerConnector.getTxBlock(txid) } catch (err) { throw lookupFailure(err, 'Transaction block') }
    },
    async get_utxos(rawParams) {
        assertRpcParamsObject(rawParams)
        const address = rawParams.address
        if (!address) {
            const e = new Error('Missing required parameter: address')
            e.code = -32602
            throw e
        }
        // Shed non-string / oversized addresses with a precise invalid-params
        // reason before handing the value to the UTXO tracker.
        try {
            validator.validateAddress(address)
        } catch (err) {
            throw toRpcError(err)
        }

        try {
            const result = await encoder.utxoTrackerConnector.getUtxosFromAddress(address)
            return result
        } catch (err) {
            logErrorOnce(logger, 'UTXO fetch error:', err)
            if (err && err.code === 'UTXO_SET_TOO_LARGE') {
                const tooLarge = new Error(err.message)
                tooLarge.code = -32010
                tooLarge.data = { reason: 'UTXO_SET_TOO_LARGE', limit: err.utxoCap }
                throw tooLarge
            }
            if (err && err.operational === true) throw toRpcError(err)
            const e = new Error(upstreamErrorMessage(err, 'UTXO fetch failed'))
            e.code = -32603
            throw e
        }
    }
}
}

// Made here rather than at module scope because the methods close over the
// encoder and network the entry builds from its environment, so requiring this
// file constructs nothing. Group order is the dispatch table's key order.
function configurePublicUtxoCap(encoder, configuration) {
    const configuredCap = (configuration && configuration.UTXO_TRACKER_MAX_ADDRESS_UTXOS) ??
        Reflect.get(process, 'env').UTXO_TRACKER_MAX_ADDRESS_UTXOS
    if (configuredCap == null) return
    encoder.utxoTrackerConnector.setMaxAddressUtxos(configuredCap)
}

function createJsonRpcController({ encoder, NETWORK, configuration = config }) {
    configurePublicUtxoCap(encoder, configuration)
    // No prototype, so the router's `in` check cannot dispatch an inherited name (constructor, toString).
    return Object.assign(
        Object.create(null),
        buildReadinessMethods({ encoder }),
        buildFeeMethods({ encoder, NETWORK }),
        buildTransactionMethods({ encoder }),
        buildCancelMethods({ encoder }),
        buildReleaseMethods({ encoder }),
        buildBroadcastMethods({ encoder }),
        buildUtxoMethods({ encoder })
    )
}

module.exports = { createJsonRpcController }
