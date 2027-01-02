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

const config = require('../common/config');
const { TEST_NETWORK_SUFFIXES, DEFAULT_SUGGESTED_FEE_MAX_PER_VBYTE, SUGGESTED_FEE_CEILING_RELAY_MULTIPLIER, QUIET_SUGGESTED_FEE_BY_NETWORK, DEFAULT_MAX_CPFP_UPLIFT_SAT, BURN_BACKSTOP_MULTIPLIER, SATOSHI_UNIT } = require('./constants.js')
const { OperationalError } = require('../build/errors')

function isTestNetworkKey(networkKey){
    const key = String(networkKey || '').toLowerCase()
    return TEST_NETWORK_SUFFIXES.some(s => key.endsWith(s))
}

// The suggested-rate ceiling in BTC/byte for `networkKey`, or null when this
// chain is unclamped. SUGGESTED_FEE_MAX_PER_VBYTE overrides the default; 0
// disables the clamp entirely.
function suggestedFeeCeilingPerByte(networkKey, satoshiUnit){
    const raw = parseFloat(config.SUGGESTED_FEE_MAX_PER_VBYTE)
    const perVbyte = Number.isFinite(raw) ? raw
        : (isTestNetworkKey(networkKey) ? DEFAULT_SUGGESTED_FEE_MAX_PER_VBYTE : 0)
    if (!(perVbyte > 0)) return null
    return perVbyte / satoshiUnit
}

function suggestedFeeCeilingFloorPerByte(relayfeePerKb){
    const relayfee = Number(relayfeePerKb)
    if (!(relayfee > 0)) return null
    return (relayfee / 1000) * SUGGESTED_FEE_CEILING_RELAY_MULTIPLIER
}

// The quiet-mainnet ceiling for one tier in coin per byte, or null where none
// applies, as for the high tier. SUGGESTED_FEE_MAX_PER_VBYTE, 0 included, replaces it.
// Never under the coin's recommended rate, so a base read low cannot drag a tier to the
// relay floor.
function quietFeeCeilingPerByte({ networkKey, tier, context, relayFeePerKb }){
    const rule = QUIET_SUGGESTED_FEE_BY_NETWORK[String(networkKey || '').toLowerCase()]
    const base = context && context.quietBaseFeePerKb
    if (!rule || !rule.multiplier[tier] || !(base > 0) || Number.isFinite(parseFloat(config.SUGGESTED_FEE_MAX_PER_VBYTE))) return null
    return Math.max(base / 1000, suggestedFeeCeilingFloorPerByte(relayFeePerKb) || 0) * rule.multiplier[tier]
}

// Resolve the node-selected rate through the same ceiling and relay floor used
// by transaction builds. The raw node rate remains with the caller so fee-drain
// limits can still anchor to what the node actually reported. `context` is what
// readSuggestionContext read; a build that names no rate prices the high tier.
function resolveSuggestedFeePerByte({ networkKey, satoshiUnit, nodeFeePerBytes, relayFeePerKb, tier = 'high', context = null }){
    let feePerBytes = nodeFeePerBytes
    let cap = suggestedFeeCeilingPerByte(networkKey, satoshiUnit)
    if (cap == null) cap = quietFeeCeilingPerByte({ networkKey, tier, context, relayFeePerKb })
    if (cap != null && feePerBytes > cap){
        const floor = suggestedFeeCeilingFloorPerByte(relayFeePerKb)
        if (floor != null && floor > cap) cap = floor
    }
    const clamped = cap != null && feePerBytes > cap * (1 + 1e-12)
    if (clamped) feePerBytes = cap
    // A full mempool evicts under its own minimum, so that is the relay floor then.
    const relayFeePerBytes = Math.max(relayFeePerKb, (context && context.mempoolMinFeePerKb) || 0) / 1000
    if (feePerBytes < relayFeePerBytes) feePerBytes = relayFeePerBytes
    return { feePerBytes, cap, clamped }
}

// The whole-unit rate (base units per vByte) quoted for a resolved suggestion: at least 1,
// and never under `minFeePerKb`, the least the node takes now.
function quotedFeePerVbyte({ feePerBytes, minFeePerKb }){
    const minimum = Math.ceil(Math.round(minFeePerKb * SATOSHI_UNIT) / 1000)
    return Math.max(1, minimum, Math.round(feePerBytes * SATOSHI_UNIT))
}

// The rate (coin per byte) a call that names none pays: the node's answer, and no less
// than the fast suggestion quoted from it, which rounds to a whole unit of at least 1.
function unnamedFeePerBytes({ feePerBytes, minFeePerKb }){
    return Math.max(feePerBytes, quotedFeePerVbyte({ feePerBytes, minFeePerKb }) / SATOSHI_UNIT)
}

function maxCpfpUpliftSat(){
    const raw = parseFloat(config.MAX_CPFP_UPLIFT_SAT)
    const bound = Number.isFinite(raw) ? raw : DEFAULT_MAX_CPFP_UPLIFT_SAT
    return (bound > 0) ? Math.floor(bound) : 0
}

// Extra fee (base units) this transaction must pay for its whole mempool
// package to reach `targetFeePerBytes`, given the unconfirmed ancestors it
// inherits. Dogecoin Core 1.14 and every modern Core select for a block by
// ANCESTOR fee rate, so a child paying the target on its own bytes still sits
// unmined behind cheap parents: the live case was a batch paying 0.01017
// DOGE/kB whose 0.00313 DOGE/kB funding ancestors dragged the package to
// 0.00896, under the 0.01 inclusion floor. Returns 0 whenever the package
// already clears the target, so this only ever raises a fee.
// `ancestorFees` is the package's fee in COIN units (what a node's mempool RPC
// reports). `ancestorFeeSatoshis` is the same quantity already in base units and
// takes precedence when supplied: the two-phase prefund below knows the commit's
// fee exactly, as an integer, and routing it through a coin-unit float would
// re-introduce the representation error the epsilon shave exists to absorb.
function packageFeeUpliftSatoshis({ currentFee, txSize, ancestorSize, ancestorFees, ancestorFeeSatoshis, targetFeePerBytes, satoshiUnit }){
    if (!(targetFeePerBytes > 0)) return 0
    if (!Number.isFinite(txSize) || txSize <= 0) return 0
    const packageSize = Number(ancestorSize)
    if (!Number.isFinite(packageSize) || packageSize <= 0) return 0
    const ancestorFeeSat = (ancestorFeeSatoshis != null)
        ? Math.round(Number(ancestorFeeSatoshis))
        : Math.round(Number(ancestorFees) * satoshiUnit)
    if (!Number.isFinite(ancestorFeeSat) || ancestorFeeSat < 0) return 0
    // Rounding up a float product costs a whole base unit whenever the rate
    // carries binary representation error (0.01/1000 is not exact, so a 3000-byte
    // package at that rate lands on 3000000.0000000005). Shave a relative
    // epsilon, twelve orders of magnitude above the double's own error and far
    // below one base unit, so the ceiling reflects the arithmetic rather than the
    // representation.
    const packageFeeExact = (packageSize + txSize) * targetFeePerBytes * satoshiUnit
    const packageFeeNeeded = Math.ceil(packageFeeExact - Math.abs(packageFeeExact) * 1e-12)
    const uplift = (packageFeeNeeded - ancestorFeeSat) - currentFee
    return (uplift > 0) ? uplift : 0
}

function backstopReferenceFeePerBytes({ nodeFeePerBytes, relayFeePerKb }){
    if (nodeFeePerBytes != null) return nodeFeePerBytes
    return relayFeePerKb > 0 ? relayFeePerKb / 1000 : null
}

// Bound a fee rate (coin per byte) by the tighter of the operator cap and the
// fixed burn backstop, both anchored on the node rate or relayfee. Both reach at least
// `minFeePerKb`, the least the node takes now, and no further on its account: an
// estimate far under it would otherwise cap every rate below what relays.
// Synchronous on purpose: the envelope cancel's suspension count is pinned.
function capCallerFeeRate({ feePerBytes, nodeFeePerBytes, relayFeePerKb, minFeePerKb = 0, maxFeePerBytes, maxFeeRateMultiplier }){
    // Anchor on the relay floor when the node has no estimate, so no cap goes missing.
    const minFeePerBytes = minFeePerKb / 1000
    let anchorFeePerBytes = backstopReferenceFeePerBytes({ nodeFeePerBytes, relayFeePerKb })
    if (anchorFeePerBytes != null) anchorFeePerBytes = Math.max(anchorFeePerBytes, minFeePerBytes / BURN_BACKSTOP_MULTIPLIER)
    // The operator cap: the tighter of MAX_FEE_RATE_KB and the relative multiplier.
    let capFeePerBytes = maxFeePerBytes
    if (maxFeeRateMultiplier && anchorFeePerBytes != null){
        const relativeCap = Math.max(anchorFeePerBytes * maxFeeRateMultiplier, minFeePerBytes)
        capFeePerBytes = (capFeePerBytes != null) ? Math.min(capFeePerBytes, relativeCap) : relativeCap
    }
    // The burn backstop bounds the rate whatever the operator caps say, so a
    // cap looser than 100x (or a loose MAX_FEE_RATE_KB alone) cannot lift it.
    const backstopFeePerBytes = anchorFeePerBytes != null ? anchorFeePerBytes * BURN_BACKSTOP_MULTIPLIER : null
    // Name the limit that binds; a cap equal to the backstop counts as the cap,
    // so default deployments log exactly what they did before.
    let limit = null
    if (capFeePerBytes != null && (backstopFeePerBytes == null || capFeePerBytes <= backstopFeePerBytes)) limit = 'cap'
    else if (backstopFeePerBytes != null) limit = 'backstop'
    const ceiling = limit === 'cap' ? capFeePerBytes : (limit === 'backstop' ? backstopFeePerBytes : null)
    // A relative epsilon, twelve orders above the double's own error, so a rate
    // typed exactly at the cap (10000 sat/kB) is not read as over it when the
    // cap's float product lands one ULP low.
    const clamped = ceiling != null && feePerBytes > ceiling * (1 + 1e-12)
    // capFeePerBytes stays the pure operator cap: refuseExcessiveFee and the
    // package uplift read it and apply the backstop on their own.
    return { anchorFeePerBytes, capFeePerBytes, backstopFeePerBytes, limit, clamped, feePerBytes: clamped ? ceiling : feePerBytes }
}

// Refuse a build whose rate MAX_FEE_RATE_KB cut under what a full mempool takes now. Only
// that operator limit can, since the other caps yield to the minimum; naming it here keeps
// the later relay check from blaming a caller whose own rate was high enough.
function refuseCapUnderMinimum({ capped, wantedFeePerBytes, relayFeePerKb, minFeePerKb }){
    const minFeePerBytes = minFeePerKb / 1000
    const met = rate => rate * (1 + 1e-12) >= minFeePerBytes
    if (!(minFeePerKb > relayFeePerKb) || met(capped.feePerBytes) || !met(wantedFeePerBytes)) return
    const perKb = rate => Math.ceil(rate * 1000 * SATOSHI_UNIT - 1e-6)
    throw new OperationalError('NODE_MINIMUM_OVER_FEE_CAP',
        `the coin node's mempool takes nothing under ${perKb(minFeePerBytes)} base units/kB right now, above this ` +
        `encoder's MAX_FEE_RATE_KB limit of ${perKb(capped.capFeePerBytes)}; retry once the minimum falls`,
        { minimumFeePerKb: perKb(minFeePerBytes), maxFeePerKb: perKb(capped.capFeePerBytes) })
}

// Describe the limit a clamp hit, for the warning the two callers log.
function clampLimitLabel(capped){
    if (capped.limit === 'cap') return 'the fee-rate cap'
    if (capped.capFeePerBytes == null) return 'the fixed burn backstop (fee-rate cap disabled)'
    return `the fixed ${BURN_BACKSTOP_MULTIPLIER}x burn backstop (tighter than the configured fee-rate cap)`
}

// The fee in base units for `vsize` bytes at `feePerBytes` (coin per byte),
// ROUNDED UP like the relay floor (ceil(size * perKb / 1000)): a truncated fee
// lands one unit under a floor the same rate clears. A whole per-kB rate
// divides exactly in BigInt, since fl(rate / 1e8) * 1e8 can fall one ULP short;
// a fractional rate takes the epsilon-shaved ceil above. A non-positive product
// keeps plain truncation.
function feeForVsize(vsize, feePerBytes, satoshiUnit){
    const exact = vsize * feePerBytes * satoshiUnit
    if (!(exact > 0)) return Math.trunc(exact)
    const ratePerKb = feePerBytes * 1000 * satoshiUnit
    const wholeRate = Math.round(ratePerKb)
    if (Number.isSafeInteger(vsize) && Number.isSafeInteger(wholeRate) &&
        Math.abs(ratePerKb - wholeRate) <= 1e-9 * Math.max(1, wholeRate)){
        return Number((BigInt(vsize) * BigInt(wholeRate) + 999n) / 1000n)
    }
    return Math.ceil(exact - Math.abs(exact) * 1e-12)
}

// The relay surcharge the soft dust rule (SOFT_DUST_FLOOR_BY_COIN) puts on a transaction:
// the whole soft limit once for every value output under it. A zero-value data carrier
// is not a payment output and adds nothing; a coin with no soft limit adds nothing.
function softDustSurchargeFor(outputValues, softDustFloor){
    if (!(softDustFloor > 0)) return 0
    let surcharge = 0
    for (const value of outputValues){
        const v = BigInt(value)
        if (v > 0n && v < BigInt(softDustFloor)) surcharge = surcharge + softDustFloor
    }
    return surcharge
}

module.exports = { isTestNetworkKey, suggestedFeeCeilingPerByte, suggestedFeeCeilingFloorPerByte, resolveSuggestedFeePerByte, quotedFeePerVbyte, unnamedFeePerBytes, maxCpfpUpliftSat, packageFeeUpliftSatoshis, backstopReferenceFeePerBytes, capCallerFeeRate, refuseCapUnderMinimum, clampLimitLabel, feeForVsize, softDustSurchargeFor }
