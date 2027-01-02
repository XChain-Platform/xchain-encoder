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
 * XChain Encoder - Encoder Class
 *
 * This file handles starting the encoder and generating transactions
 *
 ********************************************************************/

const util = require('node:util');
const { logger, SATOSHI_UNIT } = require('../constants.js')
const { resolveSuggestedFeePerByte, unnamedFeePerBytes, capCallerFeeRate, refuseCapUnderMinimum, clampLimitLabel, isTestNetworkKey } = require('../fee_policy.js')
const { readSuggestionContext, nodeMinimumFeePerKb } = require('../suggested_fee.js')

// The relay floor, per-byte rate this build charges, node rate the drain caps
// anchor to, effective cap, and dust floor, settled in that order.
function* resolveFeeRates(build){
    const { feePerKb } = build
    const feePerBytes = null
    const nodeFeePerBytes = null
    const relayFeePerKb = null
    Object.assign(build, { feePerBytes, nodeFeePerBytes, relayFeePerKb })
    yield* resolveRelayFeeRate.call(this, build)
    if (feePerKb){
        yield* useCallerFeeRate.call(this, build)
    } else {
        yield* useNodeFeeRate.call(this, build)
    }
    yield* anchorRelayFeeRate.call(this, build)
    applyFeeCapAndDustFloor.call(this, build)
}

function* resolveRelayFeeRate(build){
    const info = yield this.connector.getNetworkInfo()
    const relayFeePerKb = Number(info && info.relayfee)
    // Refuse a node that reports no usable relay floor. A plain Error, not a
    // RangeError: the node is at fault, not the input, so the API answers -32603.
    if (!Number.isFinite(relayFeePerKb) || relayFeePerKb <= 0){
        throw new Error('Node did not report a positive relayfee; transaction fee safety cannot be verified')
    }
    Object.assign(build, { relayFeePerKb })
}

function* useCallerFeeRate(build){
    const { feePerKb } = build
    let { feePerBytes, nodeFeePerBytes } = build
    // feePerKb is the caller's rate in BASE UNITS (sat/litoshi/koinu)
    // per kB: docs/openrpc.json documents it as "base units per kB" and
    // the SDK's getFeeTiers() guidance is base-unit/vByte x 1000, the
    // same unit MAX_FEE_RATE_KB uses. Convert to the internal BTC/byte
    // that the node path (BTC/kB / 1000), the constructor cap
    // (maxFeeRateKb / 1000 / SATOSHI_UNIT), and the fee formula
    // (estimatedTxSize * feePerBytes * SATOSHI_UNIT) all share. The old
    // /1000-only conversion left this path 1e8x too large: with the
    // rate cap enabled every caller rate was silently clamped (fee
    // control inert), and with it disabled a documented sat/kB rate
    // produced a ~1e8x-inflated fee.
    feePerBytes = feePerKb/1000/SATOSHI_UNIT
    // Fetch the node's own estimate regardless of the multiplier
    // setting: it anchors the relative cap below AND the absolute burn
    // backstop, which must never derive its ceiling from the caller's
    // own rate (that would let an inflated feePerKb lift the ceiling
    // with it).
    try {
        nodeFeePerBytes = (yield this.connector.getFeePerKilobyte(1))/1000
    } catch (err) {
        // No estimate: mainnet with an empty or failed estimatesmartfee,
        // or any chain whose connector relayfee fallback fails (a test
        // chain without an estimate gets relayfee x multiplier instead).
        // The relative cap has no anchor; fall back to the relayfee
        // anchor below and the absolute MAX_FEE_RATE_KB cap, if configured.
        logger.warn(util.format('Relative fee cap skipped: node fee estimate unavailable:', err.message))
    }
    Object.assign(build, { feePerBytes, nodeFeePerBytes })
    yield* readMempoolContext.call(this, build)
}

// What the node's mempool says now, and the least rate it takes, which every cap below
// and every relay check after this step must respect. A test chain reads no mempool.
function* readMempoolContext(build){
    const context = isTestNetworkKey(this.networkKey) ? null
        : yield readSuggestionContext(this.connector, this.networkKey, 'high')
    build.minFeePerKb = nodeMinimumFeePerKb(this.networkKey, build.relayFeePerKb, context)
    return context
}

function* useNodeFeeRate(build){
    const { relayFeePerKb } = build
    let { feePerBytes, nodeFeePerBytes } = build
    feePerBytes = (yield this.connector.getFeePerKilobyte(1))/1000 //Highest fee. In bitcoin context every kilobyte is 1000 bytes
    nodeFeePerBytes = feePerBytes
    // Clamp only the rate chosen ON THE CALLER'S BEHALF. nodeFeePerBytes keeps
    // the raw estimate so the fee-drain caps below still anchor to what the node
    // actually reported.
    const context = yield* readMempoolContext.call(this, build)
    const resolved = resolveSuggestedFeePerByte({ networkKey: this.networkKey, satoshiUnit: SATOSHI_UNIT,
        nodeFeePerBytes, relayFeePerKb, context })
    // Compare with a relative epsilon. Both sides are coin-per-byte floats
    // derived by dividing by 1000 and by SATOSHI_UNIT, so a ceiling that
    // EQUALS the node rate (the ordinary case on a DOGE test chain, where the
    // relay-derived floor and the node rate are both ten times relayfee) can
    // land one ULP above it and clamp the value to itself, logging a ceiling
    // breach that did not happen. A real breach is never this close.
    if (resolved.clamped){
        if (!this._suggestedFeeClampWarned){
            this._suggestedFeeClampWarned = true
            logger.warn(`Suggested fee rate ${Math.round(feePerBytes * SATOSHI_UNIT)} per vByte exceeds the ` +
                `suggested-fee ceiling; using ${Math.round(resolved.cap * SATOSHI_UNIT)} per vByte. ` +
                `Set SUGGESTED_FEE_MAX_PER_VBYTE to change or 0 to disable.`)
        }
    }
    // Never price a build under the node's own relay floor. An estimate can sit
    // under relayfee (a stale or custom estimator, a misconfigured ceiling), and a
    // caller who left the rate to the node has nothing to fix, so lift the rate here,
    // before selection, rather than refuse the build afterwards. Nor price it under the
    // fast rate estimate_fee quotes, which a caller who names that rate would pay.
    feePerBytes = unnamedFeePerBytes({ feePerBytes: resolved.feePerBytes, minFeePerKb: build.minFeePerKb })
    Object.assign(build, { feePerBytes, nodeFeePerBytes })
}

function* anchorRelayFeeRate(build){
    const { relayFeePerKb } = build
    let { nodeFeePerBytes } = build
    // Relative-cap anchor fallback. getFeePerKilobyte THROWS on mainnet when
    // estimatesmartfee has no data (fresh node, warming mempool, low
    // activity) or errors, and on any chain when the connector's relayfee
    // fallback fails, so the caller-supplied feePerKb path above leaves
    // nodeFeePerBytes null; test chains normally get relayfee x multiplier
    // (bare relayfee on regtest) instead. Without an anchor the relative cap
    // can't bound feePerKb, and if no absolute MAX_FEE_RATE_KB is set either,
    // the whole fee-drain guard is OFF exactly when a caller supplies its own
    // rate: a hostile feePerKb then drains every input into miner fee. Fall
    // back to the node's min-relay fee (always available, coin-correct) as the
    // cap anchor, matching the regtest path in getFeePerKilobyte. This anchors
    // ONLY the ceiling, never the fee actually charged; a legitimate rate on
    // an empty mempool sits well under relayfee x multiplier anyway.
    // Deliberately NOT gated on maxFeeRateMultiplier: the absolute burn
    // backstop further down needs a caller-independent reference rate even
    // when the operator disables the relative cap (multiplier 0).
    if (nodeFeePerBytes == null) nodeFeePerBytes = relayFeePerKb / 1000
    Object.assign(build, { nodeFeePerBytes })
}

// Raise a named rate to the node's current minimum where it only prices money set aside
// for a reveal: the reveal itself, and the legs of a commit that pays an explicit fee.
// The reveal has no other use for that money and no other way to relay. A rate under the
// relay minimum itself stays as named, for the relay check to refuse.
function raiseSetAsideRate(build){
    const { feePerBytes, relayFeePerKb, minFeePerKb, fee, p2shHash, options } = build
    const spendsSetAside = !!p2shHash || !!(options && options.envelopeCommitHex) || (fee != null && fee !== false)
    const ratePerKb = Math.round(feePerBytes * 1000 * SATOSHI_UNIT)
    if (!spendsSetAside || ratePerKb < Math.round(relayFeePerKb * SATOSHI_UNIT)) return
    if (feePerBytes < minFeePerKb / 1000) build.feePerBytes = minFeePerKb / 1000
}

function applyFeeCapAndDustFloor(build){
    raiseSetAsideRate(build)
    const { dust, relayFeePerKb, minFeePerKb } = build
    let { feePerBytes } = build
    // Bound the rate that prices the fee AND sizes the P2SH/P2WSH legs, so a
    // hostile feePerKb cannot drain inputs to the miner. capFeePerBytes stays
    // the pure operator cap (null when both are off), so refuseExcessiveFee
    // keeps its wording even when the burn backstop is the limit that binds.
    const capped = capCallerFeeRate({ feePerBytes, nodeFeePerBytes: build.nodeFeePerBytes, relayFeePerKb, minFeePerKb,
        maxFeePerBytes: this.maxFeePerBytes, maxFeeRateMultiplier: this.maxFeeRateMultiplier })
    refuseCapUnderMinimum({ capped, wantedFeePerBytes: feePerBytes, relayFeePerKb, minFeePerKb })
    const capFeePerBytes = capped.capFeePerBytes
    if (capped.clamped) {
        const limit = clampLimitLabel(capped)
        logger.warn(`Fee rate ${feePerBytes * 1000 * SATOSHI_UNIT} sat/kB exceeds ${limit}, clamping to ${capped.feePerBytes * 1000 * SATOSHI_UNIT} sat/kB`)
        feePerBytes = capped.feePerBytes
    }

    // A caller dust may raise the floor for this build, never lower it: a leg under the
    // relay floor strands the caller's own reveal behind an unrelayable funding tx.
    let finalDust = this.outputFloor
    if (dust){
        finalDust = Math.max(Number(dust), this.outputFloor)
    }
    // From here relayFeePerKb is the least the node takes now, so every later check judges
    // a fee by it, and the drain caps anchor to a rate that lets it through.
    Object.assign(build, { capFeePerBytes, feePerBytes, finalDust, relayFeePerKb: minFeePerKb,
        nodeFeePerBytes: capped.anchorFeePerBytes })
}

module.exports = { resolveFeeRates }
