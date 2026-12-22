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
const { OperationalError, ParamRangeError } = require('../../build/errors')
const { logger, SATOSHI_UNIT, RESERVATION_TTL_MS, BURN_BACKSTOP_MULTIPLIER } = require('../constants.js')
const { jsonSafeSat } = require('../script_amount_helpers.js')
const { maxCpfpUpliftSat, packageFeeUpliftSatoshis, backstopReferenceFeePerBytes, feeForVsize } = require('../fee_policy.js')

// The caller-fee ceilings: the rate cap, then the absolute burn backstop.
function refuseExcessiveFee(build){
    const { fee, capFeePerBytes, estimatedTxSize, nodeFeePerBytes, relayFeePerKb } = build
    // The rate ceilings judge the caller's own fee; the soft-dust surcharge is policy.
    const estimatedFee = build.estimatedFee - (build.softDustSurcharge || 0)
    // Reject a caller-supplied absolute fee whose effective rate exceeds the
    // fee-rate cap for a transaction of this estimated size. Unlike feePerKb
    // (clamped above), an explicit fee is an exact amount the caller believes
    // they are paying. Silently lowering it would change what they sign, so
    // refuse loudly instead. Without this, fee values up to the gross
    // validator limit drain every selected input into miner fee.
    if (fee != null && fee !== false && capFeePerBytes != null){
        const maxFeeSatoshis = Math.max(this.dustAmount, Math.ceil(estimatedTxSize * capFeePerBytes * SATOSHI_UNIT))
        if (estimatedFee > maxFeeSatoshis){
            throw new ParamRangeError(`fee ${estimatedFee} exceeds the maximum allowed ${maxFeeSatoshis} satoshis for a ~${estimatedTxSize}-byte transaction (fee-rate cap)`)
        }
    }

    // Absolute burn backstop that holds even when the operator disables the
    // rate cap (capFeePerBytes == null) and even when a change address is
    // supplied (which skips the burn guard below). An explicit fee above 100x
    // the node-derived fair fee for this size is almost certainly an error that
    // would drain every selected input to the miner, so refuse it. 100x matches
    // the default MAX_FEE_RATE_MULTIPLIER, so default deployments are unaffected.
    // A caller feePerKb gets the same ceiling as a clamp, in capCallerFeeRate.
    //
    // The fair-fee reference is the node estimate, or the node relayfee when no
    // estimate exists, never the caller's rate. If neither exists, an explicit-fee
    // build is refused and an ancestor uplift is skipped.
    if (fee != null && fee !== false){
        const referenceFeePerBytes = backstopReferenceFeePerBytes({ nodeFeePerBytes, relayFeePerKb })
        if (referenceFeePerBytes == null){
            throw new Error('Node reported neither a fee estimate nor a positive relayfee; the fee burn backstop cannot be anchored')
        }
        const fairFee = Math.ceil(estimatedTxSize * referenceFeePerBytes * SATOSHI_UNIT)
        const hardCeiling = Math.max(this.dustAmount, fairFee * BURN_BACKSTOP_MULTIPLIER)
        if (estimatedFee > hardCeiling){
            throw new ParamRangeError(`fee ${estimatedFee} exceeds ${BURN_BACKSTOP_MULTIPLIER}x the estimated fair fee (${fairFee} satoshis) for a ~${estimatedTxSize}-byte transaction`)
        }
    }
}

function refuseInsufficientRelayFee(build){
    const { fee, feePerKb, feePerBytes, p2shHash, estimatedTxSize, estimatedFee, relayFeePerKb } = build
    const hasExplicitFee = fee != null && fee !== false
    const hasCallerRate = feePerKb != null && feePerKb !== false
    // The node adds the soft-dust surcharge to its relay minimum, and every fee here
    // already carries it on top, so the size-based check reads the fee without it.
    const surcharge = build.softDustSurcharge || 0

    const rateFee = hasExplicitFee
        ? estimatedFee - surcharge
        : p2shHash
            ? feeForVsize(estimatedTxSize, feePerBytes, SATOSHI_UNIT)
            : estimatedFee - surcharge
    // A caller's fee or rate is judged as supplied. The node path is judged on the fee
    // it will charge, which floorEstimatedFee never lets fall under the dust threshold.
    const isNodePath = !hasExplicitFee && !hasCallerRate
    const suppliedFee = isNodePath ? Math.max(rateFee, this.dustAmount) : rateFee
    const relayFeeBaseUnitsPerKb = Math.round(relayFeePerKb * SATOSHI_UNIT)
    const minimumRelayFee = Math.ceil(estimatedTxSize * relayFeeBaseUnitsPerKb / 1000)
    if (suppliedFee >= minimumRelayFee) return

    // The node-estimate path: resolveFeeRates lifted the rate to the relay floor, so a
    // fee under it here is an estimator or operator-cap fault, not a caller error. A
    // plain Error (API -32603) refuses the unrelayable build without blaming the params.
    if (isNodePath){
        throw new Error(`fee ${suppliedFee} from the node fee estimate is below the node relay minimum ${minimumRelayFee} base units for a ~${estimatedTxSize}-byte transaction`)
    }
    if (hasExplicitFee){
        throw new ParamRangeError(`fee ${suppliedFee} is below the node relay minimum ${minimumRelayFee} base units for a ~${estimatedTxSize}-byte transaction`)
    }
    throw new ParamRangeError(`feePerKb ${feePerKb} base units/kB produces fee ${suppliedFee}, below the node relay minimum ${minimumRelayFee} base units for a ~${estimatedTxSize}-byte transaction`)
}

function* upliftForAncestors(build){
    const { unconfirmedInputTxids, feePerBytes, estimatedTxSize } = build
    let { estimatedFee } = build
    // CPFP-aware package sizing.
    //
    // A miner fills a block by ANCESTOR fee rate, so a transaction spending
    // unconfirmed inputs is only mined when its whole mempool package clears
    // the target. Paying the target on this transaction's own bytes is not
    // enough: a PRICE batch paying 0.01017 DOGE/kB sat unmined because its
    // funding ancestors pay 0.00313 DOGE/kB, putting the package at 0.00896,
    // under Dogecoin's 0.01 DOGE/kB inclusion floor. Those inputs do not
    // signal RBF, so the fee cannot be replaced afterwards; it has to be
    // right at build time. Lift this fee to carry the package instead.
    //
    // Placed after the caller-fee checks above so the caller's own fee is still
    // judged as supplied, and every ceiling those checks enforce is re-applied
    // here to the uplifted total. Any failure at all (no ancestor data, an
    // unreachable node) leaves the per-transaction fee exactly as it was.
    const cpfpUpliftBound = maxCpfpUpliftSat()
    // The unconfirmed ancestors this transaction inherits, so the prefund pass can
    // price the reveal against the WHOLE chain; 0 when nothing was measured.
    let commitAncestorSize = 0
    let commitAncestorFeeSat = 0
    if (unconfirmedInputTxids.length > 0 && feePerBytes > 0 && cpfpUpliftBound > 0 &&
        this.connector && typeof this.connector.getUnconfirmedAncestorPackage === 'function'){
        let ancestorPackage = null
        try {
            ancestorPackage = (yield this.connector.getUnconfirmedAncestorPackage(unconfirmedInputTxids))
        } catch (err) {
            logger.warn(util.format('Package fee sizing skipped: ancestor lookup failed:', err.message))
        }
        if (ancestorPackage && Number.isFinite(Number(ancestorPackage.size)) && Number(ancestorPackage.size) > 0){
            commitAncestorSize = Number(ancestorPackage.size)
            commitAncestorFeeSat = Math.round(Number(ancestorPackage.fees) * SATOSHI_UNIT)
            if (!Number.isFinite(commitAncestorFeeSat) || commitAncestorFeeSat < 0){
                commitAncestorSize = 0
                commitAncestorFeeSat = 0
            }
        }
        const wanted = ancestorPackage ? packageFeeUpliftSatoshis({
            currentFee: estimatedFee,
            txSize: estimatedTxSize,
            ancestorSize: ancestorPackage.size,
            ancestorFees: ancestorPackage.fees,
            targetFeePerBytes: feePerBytes,
            satoshiUnit: SATOSHI_UNIT
        }) : 0

        if (wanted > 0){
            const before = estimatedFee
            estimatedFee = upliftAncestorFee.call(this, build, ancestorPackage, wanted, cpfpUpliftBound)
            build.ancestorUplift = {
                wanted, applied: estimatedFee - before, ancestorSize: Number(ancestorPackage.size),
                ancestorFeeSat: Math.round(Number(ancestorPackage.fees) * SATOSHI_UNIT),
                unconfirmedInputs: unconfirmedInputTxids.length
            }
        }
    }
    Object.assign(build, { cpfpUpliftBound, commitAncestorSize, commitAncestorFeeSat, estimatedFee })
}

// The ancestor uplift actually applied, bounded by every ceiling and by the inputs.
function upliftAncestorFee(build, ancestorPackage, wanted, cpfpUpliftBound){
    const { capFeePerBytes, estimatedTxSize, nodeFeePerBytes, relayFeePerKb, feePerBytes, p2shHash, inputSatoshis,
        outputSatoshis, unconfirmedInputTxids } = build
    let { estimatedFee } = build
// Its own absolute bound first: the uplift buys ancestor bytes, and
// the rate caps below only ever measure a fee against THIS
// transaction's size.
let allowed = Math.min(wanted, cpfpUpliftBound)

if (capFeePerBytes != null){
    const maxFeeSatoshis = Math.max(this.dustAmount, Math.ceil(estimatedTxSize * capFeePerBytes * SATOSHI_UNIT))
    allowed = Math.min(allowed, maxFeeSatoshis - estimatedFee)
}

const referenceFeePerBytes = backstopReferenceFeePerBytes({ nodeFeePerBytes, relayFeePerKb })
if (referenceFeePerBytes == null){
    allowed = 0
} else {
    const fairFee = Math.ceil(estimatedTxSize * referenceFeePerBytes * SATOSHI_UNIT)
    allowed = Math.min(allowed, Math.max(this.dustAmount, fairFee * BURN_BACKSTOP_MULTIPLIER) - estimatedFee)
}

// Never spend an input that is not there. Without this bound a
// package uplift would turn a fundable build into INSUFFICIENT_FUNDS,
// which is a worse outcome than a transaction that confirms late.
if (!p2shHash){
    const headroom = inputSatoshis - outputSatoshis - BigInt(estimatedFee)
    if (headroom <= 0n) allowed = 0
    else if (allowed > 0 && headroom < BigInt(allowed)) allowed = Number(headroom)
}

if (allowed < 0) allowed = 0

if (allowed < wanted){
    const packageSize = ancestorPackage.size + estimatedTxSize
    const packageFee = Math.round(ancestorPackage.fees * SATOSHI_UNIT) + estimatedFee + allowed
    logger.warn(`Package fee uplift clamped to ${allowed} of ${wanted} base units: this transaction ` +
        `spends ${unconfirmedInputTxids.length} unconfirmed input(s) whose ancestors total ` +
        `${ancestorPackage.size} bytes. The package will pay ${Math.round(packageFee / packageSize * 1000)} ` +
        `base units/kB against a target of ${Math.round(feePerBytes * SATOSHI_UNIT * 1000)}, so it may ` +
        `stay unmined. Raise MAX_CPFP_UPLIFT_SAT, MAX_FEE_RATE_KB or the input balance to close the gap.`)
}

if (allowed > 0){
    estimatedFee = estimatedFee + allowed
}
    return estimatedFee
}

function floorEstimatedFee(build){
    let { estimatedFee } = build
    // The floor binds the base fee. The soft-dust relay surcharge rides on top of it
    // (as on the P2SH reveal path), so compare against the floor plus the surcharge.
    const floor = this.dustAmount + (build.softDustSurcharge || 0)
    if (estimatedFee < floor){
        // A reveal skips funding-input selection, so this local floor does not
        // describe a fee raise in the returned reveal transaction. Report only
        // a caller's explicit fee that this funding build actually raised.
        if (build.requestedFee != null && !build.p2shHash){
            build.dustFloorRaise = { from: estimatedFee, to: floor }
        }
        estimatedFee = floor
    }
    Object.assign(build, { estimatedFee })
}

function prefundRevealPackage(build){
    const { revealPrefund, p2shHash, feePerBytes, cpfpUpliftBound, estimatedTxSize, commitAncestorSize, estimatedFee,
        commitAncestorFeeSat } = build
    // Two-phase package prefund.
    //
    // A reveal spends nothing but the commit's own outputs, so the two are
    // ALWAYS one mempool package and the miner judges them on the package's
    // ancestor fee rate. The reveal's fee is money the commit set aside, and
    // the reveal has no other input to raise it from, so a commit that ends
    // up under the target rate drags the whole package under it and the
    // reveal cannot rescue itself: the pair sits unmined with a confirmed
    // commit stranded behind it. This is the shape a PRICE batch publish
    // takes, and the commit lands under target whenever the caller supplies
    // an explicit fee below the node's rate, or its own CPFP uplift was
    // clamped (see the warning above), or its size estimate ran short.
    //
    // So prefund the reveal at the PACKAGE rate rather than at its own: the
    // reveal carries the commit's shortfall, plus the shortfall of whatever
    // unconfirmed ancestors the commit inherits. The money comes out of
    // change, not out of thin air, and the commit's own fee is untouched -
    // the pair's total is what a miner weighs, and only the reveal can still
    // be raised at this point.
    //
    // This cannot live in the emission branch that sized the commit output:
    // input selection, the caller-fee ceilings and the CPFP uplift all run
    // after it, and the commit's fee and size are only final here.
    if (revealPrefund && !p2shHash && feePerBytes > 0 && cpfpUpliftBound > 0){
        const wanted = packageFeeUpliftSatoshis({
            currentFee: revealPrefund.revealFee,
            txSize: revealPrefund.revealSize,
            ancestorSize: estimatedTxSize + commitAncestorSize,
            ancestorFeeSatoshis: estimatedFee + commitAncestorFeeSat,
            targetFeePerBytes: feePerBytes,
            satoshiUnit: SATOSHI_UNIT
        })

        if (wanted > 0){
                applyRevealPrefund.call(this, build, wanted)
        }
    }
}

// Moves the bounded prefund into the commit output that carries the reveal's fee.
function applyRevealPrefund(build, wanted){
    const { cpfpUpliftBound, inputSatoshis, estimatedFee, commitAncestorSize, estimatedTxSize,
        commitAncestorFeeSat, feePerBytes, psbt, envelopeContext, nodeFeePerBytes, relayFeePerKb } = build
    const { revealPrefund } = build; let { outputSatoshis } = build
// The same absolute bound the single-tx uplift answers to: this buys someone
// else's bytes, so no rate cap on one transaction's size can bound it.
let allowed = Math.min(wanted, cpfpUpliftBound)

// Bound the pair's total fee by the same node-anchored burn backstop as a
// single transaction. Ancestor bytes can justify a package uplift, but cannot
// raise the amount this commit and reveal are allowed to burn on their own.
const referenceFeePerBytes = backstopReferenceFeePerBytes({ nodeFeePerBytes, relayFeePerKb })
let backstopRoom = 0
if (referenceFeePerBytes != null){
    const pairSize = estimatedTxSize + revealPrefund.revealSize
    const fairFee = Math.ceil(pairSize * referenceFeePerBytes * SATOSHI_UNIT)
    const ceiling = Math.max(this.dustAmount, fairFee * BURN_BACKSTOP_MULTIPLIER)
    backstopRoom = ceiling - (estimatedFee - (build.softDustSurcharge || 0)) - revealPrefund.revealFee
}
const clampedByBackstop = backstopRoom < allowed
allowed = Math.min(allowed, backstopRoom)

// Never spend an input that is not there. The prefund is paid out
// of change, so it is bounded by what change actually holds;
// turning a fundable build into INSUFFICIENT_FUNDS would be a
// worse outcome than a package that confirms late.
const headroom = inputSatoshis - outputSatoshis - BigInt(estimatedFee)
if (headroom <= 0n) allowed = 0
else if (headroom < BigInt(allowed)) allowed = Number(headroom)
if (allowed < 0) allowed = 0

if (allowed < wanted){
    const packageSize = commitAncestorSize + estimatedTxSize + revealPrefund.revealSize
    const packageFee = commitAncestorFeeSat + estimatedFee + revealPrefund.revealFee + allowed
    const advice = clampedByBackstop
        ? `The ${BURN_BACKSTOP_MULTIPLIER}x burn backstop over the commit and reveal bytes limited the prefund; ` +
            `wait for the unconfirmed ancestors to confirm or fund the build from confirmed inputs.`
        : `Raise MAX_CPFP_UPLIFT_SAT, the commit's fee, or the input balance.`
    logger.warn(`Reveal package prefund clamped to ${allowed} of ${wanted} base units: this commit ` +
        `pays ${estimatedFee} base units over ~${estimatedTxSize} bytes, so the commit/reveal package ` +
        `will pay ${Math.round(packageFee / packageSize * 1000)} base units/kB against a target of ` +
        `${Math.round(feePerBytes * SATOSHI_UNIT * 1000)}. The reveal cannot raise its own fee later, ` +
        `so the pair may stay unmined. ${advice}`)
}

if (allowed > 0){
    this.raiseOutputValue(psbt, revealPrefund.outputIndex, allowed)
    outputSatoshis = outputSatoshis + BigInt(allowed)
    revealPrefund.revealFee = revealPrefund.revealFee + allowed
    // The envelope reveal is built in THIS call against these two
    // numbers, so both have to move with the output or its change
    // output would silently hand the uplift back to the caller.
    if (envelopeContext){
        envelopeContext.commitValue = envelopeContext.commitValue + allowed
        envelopeContext.revealFee = envelopeContext.revealFee + allowed
    }
}
    build.revealPrefundRaise = { wanted, applied: allowed }
    Object.assign(build, { outputSatoshis })
}

function computeChange(build){
    const { estimatedFee, inputSatoshis, outputSatoshis, p2shHash, reservedCandidates, change, requestedFee } = build
    // Validate the fee BEFORE the BigInt conversion below: BigInt(estimatedFee)
    // throws an opaque error on a NaN/Infinity fee, where this check names the cause.
    // A plain Error (API -32603): the validator already bounds every caller fee
    // input, so a non-integer here comes from node-derived rates or a build bug.
    if (!Number.isFinite(estimatedFee) || !Number.isInteger(estimatedFee)) {
        throw new Error('Fee calculation produced invalid result. Check that all UTXO values and fees are valid integers.')
    }

    // Exact change math in BigInt: with a >2^53-1-sat input, Number
    // subtraction would round the change (and the caller would sign a
    // PSBT whose change is off by up to ~2 sats per 2^53).
    const changeSatoshis = inputSatoshis - outputSatoshis - BigInt(estimatedFee)

    // Reject a genuinely under-funded selection instead of returning an
    // unbroadcastable PSBT whose outputs exceed its inputs (the caller would
    // sign it and the network would reject it). Scoped to the funding/single
    // tx path: the reveal (p2shHash set) funds itself from phase-1 outputs
    // and never runs input selection, so inputSatoshis is 0 there by design
    // and a negative "change" is expected and harmless.
    if (!p2shHash && changeSatoshis < 0) {
        const required = outputSatoshis + BigInt(estimatedFee)
        // Name the reserved candidates when there were any: the shortfall then
        // comes from inputs another build of the last RESERVATION_TTL_MS still
        // holds, not from an under-funded address, and the caller's fix is to
        // broadcast that build or wait, not to fund the address. Found live on
        // TDOGE: two spendable outputs plus dust, two un-broadcast
        // builds, and the third build reported the dust output as the whole
        // balance, which the wallet rendered as "not enough funds". Same
        // wording as the zero-selected branch above so one reader handles both.
        const held = reservedCandidates > 0
            ? `; ${reservedCandidates} candidate input(s) are reserved by a transaction built in the last ` +
              `${Math.round(RESERVATION_TTL_MS / 60000)} minutes; broadcast that transaction or wait for the reservation to lapse`
            : ''
        // The fee named is the one this build charges. When the floor raised an
        // explicit fee, say so: the caller asked for less and should see why more is required.
        const raised = (requestedFee != null && requestedFee !== estimatedFee)
        const raisedNote = raised ? `, raised from the requested fee ${requestedFee}` : ''
        throw new OperationalError(
            'INSUFFICIENT_FUNDS',
            `insufficient funds: selected inputs total ${inputSatoshis} but ${required} is required (outputs ${outputSatoshis} + fee ${estimatedFee}${raisedNote})${held}`,
            { required: jsonSafeSat(required), available: jsonSafeSat(inputSatoshis), outputs: jsonSafeSat(outputSatoshis), fee: estimatedFee,
                ...(raised ? { requestedFee } : {}), reservedCandidates }
        )
    }

    if ((changeSatoshis > this.dustAmount) && !change) {
        throw new OperationalError('CHANGE_ADDRESS_REQUIRED', 'Transaction would burn significant satoshis as fees. Please provide a change address.')
    }
    Object.assign(build, { changeSatoshis })
}

module.exports = { refuseExcessiveFee, refuseInsufficientRelayFee, upliftForAncestors, floorEstimatedFee, prefundRevealPackage, computeChange }
