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

const { MAX_UTXO_COUNT, MAX_STANDARD_TX_WEIGHT, parseSatoshiAmount } = require('../../common/validator')
const { OperationalError, ParamTypeError, ParamRangeError } = require('../../build/errors')
const { SATOSHI_UNIT, RESERVATION_TTL_MS, Encoding } = require('../constants.js')
const { jsonSafeSat } = require('../script_amount_helpers.js')
const { feeForVsize } = require('../fee_policy.js')
const { isUnconfirmedUtxo, outpointKey } = require('./input_candidates.js')
const { nestedP2wpkhRedeem } = require('./nested_segwit.js')
const { clearsStrippedFloor } = require('./stripped_floor.js')
const { inputSigopBytes, relayFeeFloor } = require('./relay_fee_floor.js')
const { createInputQueue, addSelectedInput } = require('./selected_inputs.js')
const { prepareTwoStepReveal } = require('./envelope_two_step.js')

function initSelection(build){
    const { fee, psbt, softDustSurcharge } = build
    let { estimatedTxSize } = build
    estimatedTxSize = estimatedTxSize + 43 // change output (worst case: taproot)
    // The output-count varint is 1 byte up to 252 outputs and 3 bytes past that; the
    // 10-byte header counted in initEmissionState assumed 1. A MULTISIGN payload plus
    // the customOutputs cap can pass 252 outputs.
    if (psbt && psbt.txOutputs.length + 1 > 252) estimatedTxSize = estimatedTxSize + 2

    let estimatedFee = 0
    // The caller's explicit fee as asked, before the relay minimum or an ancestor package
    // can raise it; errors name both when they differ.
    let requestedFee = null
    if (fee != null && fee !== false) {
        // Re-parse with the same exact-integer arbiter the validator uses
        // (toExactInt-based), not parseInt: parseInt silently truncates a
        // fractional value ("100.5" -> 100) for direct library callers that
        // bypass validateFee. parseSatoshiAmount throws RangeError
        // ("fee must be a non-negative integer") on any non-exact or negative
        // value, preserving the previous error contract.
        requestedFee = parseSatoshiAmount(fee, 'fee')
        // An explicit fee pays for size; the soft-dust relay surcharge rides on top.
        estimatedFee = requestedFee + (softDustSurcharge || 0)
    }

    const selectedInputCount = 0
    // Txids of the SELECTED inputs that are still in the mempool. Their
    // ancestor package is what CPFP sizing below has to pay for. An entry with no
    // confirmations field counts as unconfirmed (isUnconfirmedUtxo), so it is sized as
    // a mempool parent; a confirmed one reports an empty ancestor package and asks for nothing.
    const unconfirmedInputTxids = []
    // Candidates the loop skipped because another build holds them. Reported
    // when nothing could be selected, so the caller learns the inputs exist
    // and are spoken for rather than that the address is empty.
    const reservedCandidates = 0
    // Whether the segwit marker and flag have been counted; see framingBytesForInput.
    const segwitMarkerCounted = false
    Object.assign(build, { estimatedTxSize, estimatedFee, requestedFee, selectedInputCount, unconfirmedInputTxids,
        reservedCandidates, segwitMarkerCounted })
}

// The fee selection has to cover: the fee the build will finally charge, which the
// post-selection floor (floorEstimatedFee) never lets fall under the relay minimum.
// Stopping at the unfloored fee left a fundable spend one input short.
function selectionTargetFee(build, estimatedTxSize, estimatedFee){
    return Math.max(estimatedFee, relayFeeFloor(build, estimatedTxSize))
}

// Transaction framing an input adds beyond its own estimated size: the segwit marker
// and flag (2 weight units, rounded up to 1 vB) with the first witness input, and two
// more bytes of input-count varint when the 253rd input is added.
function framingBytesForInput(build, utxo, selectedInputCount, nested){
    let bytes = 0
    if (!build.segwitMarkerCounted && (nested || this.isSegwitUTXO(utxo))){
        build.segwitMarkerCounted = true
        bytes = bytes + 1
    }
    if (selectedInputCount === 253) bytes = bytes + 2
    return bytes
}

function refuseOverweightSelection(estimatedTxSize, selectedInputCount){
    const estimatedWeight = estimatedTxSize * 4
    if (estimatedWeight <= MAX_STANDARD_TX_WEIGHT) return
    throw new ParamRangeError(
        `estimated transaction weight ${estimatedWeight} WU with ${selectedInputCount} input(s) exceeds ` +
        `the standard limit (${MAX_STANDARD_TX_WEIGHT} WU); split the spend into smaller transactions`
    )
}

function* selectFundingInputs(build){
    const { p2shHash } = build
    if (build.options && build.options.envelopeCommitHex){
        prepareTwoStepReveal.call(this, build)
        return
    }
    if (!p2shHash){//The p2sh input is already created before
        yield* selectInputs.call(this, build)
        refuseEmptySelection.call(this, build)
        refuseFirstInputRace.call(this, build)
    }
}

// Walks the ordered candidates, claiming and adding inputs until they cover
// outputs plus fee (or, in exact-input mode, until every named one is spent).
function* selectInputs(build){
    const { utxos, preparedData, exactInputs, firstReservedOutpoint, callReservations, psbt, utxoSequence,
        attachPrevTx, fee, feePerBytes, outputSatoshis, unconfirmedInputTxids, softDustSurcharge } = build
    let { estimatedTxSize, estimatedFee, inputSatoshis, selectedInputCount, reservedCandidates } = build
    const now = Date.now()
    this.evictExpiredReservations(now)
    let nextUtxoIndex = 0
    // One fetch and parse per parent txid for this build; never shared across builds.
    const prevTxMemo = new Map(), prevTxBudget = { bytes: 0 }
    const inputQueue = createInputQueue(psbt)
    while (nextUtxoIndex < utxos.length){
        refuseCappedSelection.call(this, build, nextUtxoIndex, inputSatoshis, estimatedTxSize, estimatedFee, selectedInputCount, now)
        const nextUtxo = utxos[nextUtxoIndex]

        refuseUnsignableInput.call(this, preparedData, nextUtxo, build.options)

        if (skipReservedInput.call(this, callReservations, nextUtxo, exactInputs, firstReservedOutpoint, now)){
            reservedCandidates = reservedCandidates + 1
            nextUtxoIndex = nextUtxoIndex + 1
            continue
        }

        nextUtxo.value = parseSatoshiAmount(nextUtxo.value, `utxos[${nextUtxoIndex}].value`, { allowBig: true })

        const nestedRedeem = nestedP2wpkhRedeem.call(this, build, nextUtxo)
        const added = yield* addSelectedInput.call(this, inputQueue, nextUtxo, utxoSequence, attachPrevTx, estimatedTxSize, inputSatoshis, build.fetchedFromTracker, nestedRedeem, prevTxMemo, prevTxBudget)
        estimatedTxSize = added.estimatedTxSize
        inputSatoshis = added.inputSatoshis

        selectedInputCount = selectedInputCount + 1
        build.inputSigopBytes = (build.inputSigopBytes || 0) + inputSigopBytes(nextUtxo)
        estimatedTxSize = estimatedTxSize + framingBytesForInput.call(this, build, nextUtxo, selectedInputCount, !!nestedRedeem)
        refuseOverweightSelection(estimatedTxSize, selectedInputCount)

        if (isUnconfirmedUtxo(nextUtxo)){
            unconfirmedInputTxids.push(nextUtxo.txid)
        }

        // A rate-priced fee also carries the soft-dust relay surcharge (0 off Dogecoin).
        if (fee == null || fee === false) {
            estimatedFee = feeForVsize(estimatedTxSize, feePerBytes, SATOSHI_UNIT) + (softDustSurcharge || 0)
        }

        // Exact-input mode never stops early: the caller named this set
        // because the transaction has to descend from all of it (a CPFP
        // rescue) or spend a specific output (a deliberate chain). Stopping
        // at sufficiency is exactly the behaviour that made a stuck batch
        // unrescuable through this API. Any surplus goes to change, which
        // the shortfall/change math below already handles.
        const targetFee = selectionTargetFee(build, estimatedTxSize, estimatedFee)
        if (!exactInputs && inputSatoshis >= outputSatoshis + BigInt(targetFee)){
            // The floor check sizes each input's scriptSig from its fields, so attach them first.
            inputQueue.flush()
            if (clearsStrippedFloor.call(this, build, inputSatoshis, targetFee)) break
        }

        nextUtxoIndex = nextUtxoIndex + 1
    }
    inputQueue.flush()
    Object.assign(build, { estimatedTxSize, estimatedFee, inputSatoshis, selectedInputCount, reservedCandidates })
}

function refuseCappedSelection(build, nextUtxoIndex, inputSatoshis, estimatedTxSize, estimatedFee, selectedInputCount, now){
    if (selectedInputCount < MAX_UTXO_COUNT) return
    if (remainingCandidatesCanFund.call(this, build, nextUtxoIndex, inputSatoshis, estimatedTxSize, estimatedFee, now)){
        throw new ParamRangeError(
            `selected input count would exceed the maximum (${MAX_UTXO_COUNT}) inputs for a single transaction`
        )
    }
    throw new OperationalError(
        'NO_CONFIRMED_UTXO',
        `no input selection can fund the transaction within the ${MAX_UTXO_COUNT}-input maximum without ` +
        'waiting for a larger output to confirm or consolidating the confirmed outputs',
        { selectedInputCount, maximum: MAX_UTXO_COUNT }
    )
}

function remainingCandidatesCanFund(build, nextUtxoIndex, inputSatoshis, estimatedTxSize, estimatedFee, now){
    const { utxos, exactInputs, firstReservedOutpoint, outputSatoshis, callReservations } = build
    const required = outputSatoshis + BigInt(selectionTargetFee(build, estimatedTxSize, estimatedFee))
    let available = inputSatoshis
    for (let index = nextUtxoIndex; index < utxos.length; index++){
        const candidate = utxos[index]
        const key = outpointKey(candidate)
        if (!exactInputs && key !== firstReservedOutpoint && this.isOutpointReserved(key, now, callReservations.scope)){
            continue
        }
        available += BigInt(parseSatoshiAmount(candidate.value, `utxos[${index}].value`, { allowBig: true }))
        if (available >= required) return true
    }
    return false
}

function refuseUnsignableInput(preparedData, nextUtxo, options){
    // One-call envelope commit inputs MUST be segwit. That path's reveal is
    // pre-built against the UNSIGNED commit's txid, which is only stable when
    // no selected input's signature lands in the txid-covered serialization.
    // The explicit two-step path waits for the signed commit instead. Enforced as native-segwit
    // (witness-program scriptPubKey): a P2SH-wrapped segwit UTXO is
    // indistinguishable from plain P2SH here and its scriptSig
    // (redeem-script push) shifts the txid, so it is refused too --
    // stricter than the spec's floor, never looser. Fail closed
    // rather than skip: silently dropping a caller's coin-control
    // input would change what they spend.
    if (preparedData["encoding"] === Encoding.TAPROOT && !this.isSegwitUTXO(nextUtxo) &&
        !(options && options.twoStepEnvelope)){
        throw new ParamTypeError(
            `TAPROOT commit inputs must be native-segwit UTXOs (witness-program scriptPubKey); ` +
            `utxo ${nextUtxo.txid}:${nextUtxo.vout} is not. A non-segwit input would shift the ` +
            `commit txid at signing time and strand the pre-built reveal.`)
    }

    // Refuse a witness-program input on a chain whose consensus rules have
    // no segwit: there the output is anyone-can-spend and a witnessUtxo
    // input signs nothing the network enforces. Fail closed, never skip.
    if (this.network.supportsSegwit === false && this.isSegwitUTXO(nextUtxo)){
        throw new ParamTypeError(
            `Input ${nextUtxo.txid}:${nextUtxo.vout} carries a witness-program scriptPubKey, ` +
            `which this network does not support (no segwit). Spend legacy inputs on this chain.`)
    }
}

// True when another build holds this candidate; otherwise claims it for this build.
function skipReservedInput(callReservations, nextUtxo, exactInputs, firstReservedOutpoint, now){
    // Double-spend guard: skip any outpoint another create_tx from the same
    // client key claimed within RESERVATION_TTL_MS, and reserve the ones we take. Two
    // same-client calls for one address would otherwise both pick the largest
    // UTXOs and build conflicting double-spends (or, with identical
    // outputs, the identical transaction). Reserve synchronously here
    // (before the getTransactionHex await below) so a concurrent call
    // observes the claim. Applies to caller-supplied sets too: the SDK
    // and wallet hand over a tracker-fetched set as `utxos`, and the
    // tracker keeps publishing a spent input until it sees the spend,
    // so a chained send re-supplies the input the previous build took.
    // A caller that truly wants to respend a reserved input (an RBF
    // bump) waits out the TTL or restarts the encoder; that is the
    // price of not building the same-client spend twice.
    // Exact-input mode settled reservations up front: it claimed every
    // named outpoint, or refused the build. Re-checking here would see
    // this call's OWN claims and skip the whole set.
    if (!exactInputs){
        const key = outpointKey(nextUtxo)
        // Skip outpoints reserved by OTHER calls, but NOT the one this
        // call pre-reserved for ins[0] above (the obfuscation key binds to it).
        if (key !== firstReservedOutpoint && this.isOutpointReserved(key, now, callReservations.scope)){
            return true
        }
        if (key !== firstReservedOutpoint){
            this.claimOutpoint(callReservations, key, now)
        }
    }
    return false
}

function refuseEmptySelection(build){
    const { selectedInputCount, reservedCandidates, outputSatoshis, estimatedTxSize } = build
    // Report the fee the build would charge, floor included.
    const estimatedFee = selectionTargetFee(build, estimatedTxSize, build.estimatedFee)
    // The caller-facing MAX_UTXO_COUNT cap is intentionally NOT
    // applied to the fetched set before selection (a rich address must
    // stay spendable). Bound the SELECTED input count as a work and PSBT-size
    // limit; the estimated-weight check above is the standard relay-size guard.
    if (selectedInputCount > MAX_UTXO_COUNT){
        throw new ParamRangeError(`selected input count (${selectedInputCount}) exceeds the maximum (${MAX_UTXO_COUNT}) inputs for a single transaction`)
    }
    refuseOverweightSelection(estimatedTxSize, selectedInputCount)

    // No spendable input was selected on the funding/single-tx path: the
    // set was empty of usable outputs or every candidate is reserved by a
    // concurrent selection. Report insufficient funds here, before
    // the fee-rate cap math below, which would otherwise reject a fixed
    // fee against a zero-input transaction's tiny size and mask the real
    // cause. (The reveal path has p2shHash set and never reaches here.)
    if (selectedInputCount === 0){
        // Name the real cause when the inputs exist but are spoken for: a
        // chained send that re-supplied an input the previous build took
        // is not an empty address, and the caller's fix is to wait for
        // that spend to reach the tracker, not to fund the address.
        const allReserved = reservedCandidates > 0
        throw new OperationalError(
            'INSUFFICIENT_FUNDS',
            allReserved
                ? `insufficient funds: all ${reservedCandidates} candidate input(s) are reserved by a transaction ` +
                  `built in the last ${Math.round(RESERVATION_TTL_MS / 60000)} minutes; broadcast that transaction ` +
                  'and wait for its change to appear, or wait for the reservation to lapse'
                : 'insufficient funds: no spendable inputs available (all candidates reserved or empty)',
            { required: jsonSafeSat(outputSatoshis + BigInt(estimatedFee)), available: 0, outputs: jsonSafeSat(outputSatoshis), fee: estimatedFee, reservedCandidates }
        )
    }
}

function refuseFirstInputRace(build){
    const { hasActionPayload, preparedData, txidFirstInput, psbt } = build
    // Fail-closed ins[0] invariant. OP_RETURN and MULTISIGN
    // obfuscate their payload with txidFirstInput, and the decoder derives its
    // deobfuscation key from the first input's txid, so the action only decodes if
    // that outpoint actually landed at ins[0]. The head-of-order splice above makes
    // that true by construction whenever an outpoint could be pre-reserved; it
    // cannot when EVERY fetched outpoint was already reserved and one of them then
    // freed before selection. Fail here so the caller retries, instead of returning
    // a valid transaction whose action silently decodes to nothing (inputs spent,
    // fee burned). P2SH/P2WSH are excluded: on the funding tx they do not use
    // txidFirstInput at all, and on the reveal tx (p2shHash set) this block does not
    // run and the key is re-bound to the phase-1 txid.
    // A payment-only transaction has no action, hence no
    // obfuscation key bound to the first input. The guard below exists to
    // stop an action from silently decoding to nothing; with nothing to
    // decode it would only fail a perfectly good payment whose input
    // selection shifted under a concurrent reservation.
    const keyBindsToFirstInput =
        hasActionPayload && (
            preparedData["encoding"] === Encoding.OP_RETURN ||
            preparedData["encoding"] === Encoding.MULTISIGN
        )
    if (keyBindsToFirstInput && txidFirstInput != null){
        // psbt.txInputs[0].hash is the internal little-endian outpoint hash; copy
        // before reversing so the PSBT's own buffer is not mutated.
        const actualFirstTxid = Buffer.from(psbt.txInputs[0].hash).reverse().toString('hex')
        if (actualFirstTxid !== txidFirstInput){
            throw new OperationalError(
                'INPUT_SELECTION_RACE',
                'input selection raced a concurrent reservation: the obfuscation key is bound to an outpoint that is not the first input; retry the request',
                { expectedFirstInput: txidFirstInput, actualFirstInput: actualFirstTxid }
            )
        }
    }
}

module.exports = { initSelection, selectFundingInputs }
