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
 **********************************************************************/

const bitcoin = require('bitcoinjs-lib')
const { OperationalError, ParamTypeError, ParamRangeError } = require('../../build/errors')
const { TAPROOT_LEAF_VERSION, Encoding, SATOSHI_UNIT, BURN_BACKSTOP_MULTIPLIER, MAX_SAFE_SATOSHI_BIG, ENVELOPE_REVEAL_ROOM_PER_VBYTE, logger } = require('../constants.js')
const { envelopeTapLeafHash } = require('../script_amount_helpers.js')
const { backstopReferenceFeePerBytes, feeForVsize, isTestNetworkKey } = require('../fee_policy.js')
const { minimumRelayFee } = require('./relay_fee_floor.js')
const { validateDust } = require('../../common/validator/fee_and_utxo_checks.js')

function hasUnlockingData(input){
    return input.script.length > 0 || input.witness.length > 0
}

function parseSignedCommit(hex){
    let tx
    try {
        tx = bitcoin.Transaction.fromHex(hex)
    } catch (err) {
        throw new ParamTypeError('options.envelopeCommitHex must be a valid signed transaction hex string')
    }
    if (tx.ins.length === 0 || tx.ins.some(input => !hasUnlockingData(input))){
        throw new ParamTypeError('options.envelopeCommitHex must be fully signed: every commit input needs scriptSig or witness unlocking data')
    }
    return tx
}

function locateCommitOutput(tx, envelopeContext){
    const matches = []
    for (let i = 0; i < tx.outs.length; i++) {
        if (tx.outs[i].script.equals(envelopeContext.commitPayment.output)) matches.push(i)
    }
    if (matches.length !== 1){
        throw new ParamTypeError('options.envelopeCommitHex must contain exactly one output for this envelope leaf')
    }
    return matches[0]
}

// The patched u64 reader hands back a BigInt above 2^53-1, and a bare Number()
// would round it, so the reveal would be sized from a value its input does not carry.
function exactCommitValue(raw){
    const tooLarge = typeof raw === 'bigint' ? raw > MAX_SAFE_SATOSHI_BIG : !Number.isSafeInteger(raw)
    if (tooLarge){
        throw new ParamRangeError(`options.envelopeCommitHex commit output value ${String(raw)} exceeds the maximum safe satoshi amount (${Number.MAX_SAFE_INTEGER})`)
    }
    return Number(raw)
}

// The money a commit holds beside its reveal fee, for a reveal or cancel at a higher node
// minimum. At least the dust amount is held in all, which encoders up to 1.0.13 ask of a
// commit. It is worked out from the reveal alone, so a later reveal call knows what the
// commit call added. A test chain reads no mempool, so its minimum never rises and it holds nothing.
function revealRoom(context){
    if (isTestNetworkKey(this.networkKey)) return 0
    const held = Math.max(this.dustAmount, context.revealVsize * ENVELOPE_REVEAL_ROOM_PER_VBYTE)
    return Math.max(0, held - context.revealFee)
}

// Move that room out of change into the commit output, for a one-call pair and a two-step
// commit alike. Change keeps the output floor, so the room never refuses a build, drops a
// change output or adds to a fee. A remainder under that floor would go to the miner, so
// what the room can take of it is held too. The package prefund has already raised
// revealFee, and the reveal must keep that as fee, so the room is sized from the reveal's
// own rate.
function holdRevealRoom(build){
    const { envelopeContext: context, revealPrefund, estimatedFee, inputSatoshis, outputSatoshis, change, psbt } = build
    if (!context || !change) return
    const prefund = build.revealPrefundRaise ? build.revealPrefundRaise.applied : 0
    const room = revealRoom.call(this, { ...context, revealFee: context.revealFee - prefund })
    const left = inputSatoshis - outputSatoshis - BigInt(estimatedFee)
    const floor = BigInt(this.outputFloor)
    const spare = left < floor ? left : left - floor
    const held = spare < BigInt(room) ? Number(spare) : room
    if (held <= 0) return
    this.raiseOutputValue(psbt, revealPrefund.outputIndex, held)
    context.commitValue += held
    build.outputSatoshis = outputSatoshis + BigInt(held)
}

// The fee a reveal keeps of what its commit holds: what this call's rate asks for, plus
// anything held past the room, which is the commit's package prefund. The rest is change.
function revealFeeOf(context, fundedFee, room, ceiling){
    if (fundedFee > ceiling) return context.revealFee
    return Math.min(fundedFee, Math.max(context.revealFee, fundedFee - room))
}

function bindSignedCommitValue(build, tx, commitVout){
    const context = build.envelopeContext
    const actualValue = exactCommitValue(tx.outs[commitVout].value)
    const commitDust = build.options.envelopeDust === undefined
        ? null : validateDust(build.options.envelopeDust, 'options.envelopeDust')
    const pad = context.revealPadNeeded ? this.outputFloor : 0
    const fundedFee = actualValue - build.finalDust - pad
    const minimumFee = minimumRelayFee(context.revealVsize, build.relayFeePerKb)
    if (fundedFee < minimumFee){
        throw new OperationalError('ENVELOPE_COMMIT_UNDERFUNDED', `envelope commit leaves a ${fundedFee} satoshi reveal fee, below the ${minimumFee} satoshi minimum; build the commit again if it is not sent yet, else recover it with create_envelope_cancel_tx`)
    }
    const reference = backstopReferenceFeePerBytes(build)
    if (!(reference > 0)) throw new Error('Reveal fee safety cannot be verified without a node or relay fee reference')
    const ceiling = Math.max(this.dustAmount,
        feeForVsize(tx.virtualSize() + context.revealVsize, reference, SATOSHI_UNIT) * BURN_BACKSTOP_MULTIPLIER)
    context.commitValue = actualValue
    if (fundedFee < context.revealFee){
        logger.warn(`Envelope commit funds ${fundedFee} satoshis for the reveal, under the ${context.revealFee} this call's rate asks for; its change output stays a CPFP handle`)
    }
    const feeOf = funded => revealFeeOf(context, funded, revealRoom.call(this, context), ceiling)
    const fee = feeOf(fundedFee)
    if (commitDust !== null && commitDust !== build.finalDust){
        build.envelopeDustMismatch = { commitDust, revealDust: build.finalDust,
            feeChange: fee - feeOf(fundedFee + build.finalDust - commitDust) }
    }
    context.revealFee = fee
    if (fundedFee > ceiling) logger.warn(`Envelope commit funds ${fundedFee} satoshis for the reveal, above the burn ceiling; returning the excess as reveal change`)
}

function controlBlockFor(envelopeContext, network){
    const payment = bitcoin.payments.p2tr({
        internalPubkey: envelopeContext.internalPubkey,
        scriptTree: { output: envelopeContext.envelopeScript },
        redeem: { output: envelopeContext.envelopeScript, redeemVersion: TAPROOT_LEAF_VERSION },
        network
    })
    return payment.witness[payment.witness.length - 1]
}

function prepareTwoStepReveal(build){
    const tx = parseSignedCommit(build.options.envelopeCommitHex)
    const envelopeContext = build.envelopeContext
    const commitVout = locateCommitOutput(tx, envelopeContext)
    bindSignedCommitValue.call(this, build, tx, commitVout)
    const commitTxid = tx.getId()
    const outpoint = `${commitTxid}:${commitVout}`
    const now = Date.now()
    if (this.isOutpointReserved(outpoint, now, build.callReservations.scope)){
        throw new OperationalError(
            'ENVELOPE_COMMIT_OUTPOINT_RESERVED',
            `envelope commit output ${outpoint} is reserved by another transaction built inside the ` +
                'reservation window (a reveal already built from this commit, an envelope cancel, or any ' +
                'create_tx from this same client that selected it); broadcast that transaction, release its reservation, or wait ' +
                'for the reservation to lapse',
            { outpoint }
        )
    }
    this.claimOutpoint(build.callReservations, outpoint, now)
    build.twoStepSignedCommit = tx
    build.twoStepEnvelopeContext = envelopeContext
    build.twoStepCommitVout = commitVout
    build.envelopeContext = null
    build.revealPrefund = null
    build.p2shHash = commitTxid
}

function envelopeRecord(envelopeContext, commitTxid, commitVout, controlBlock){
    const record = {
        commitVout,
        commitValue: envelopeContext.commitValue,
        commitAddress: envelopeContext.commitPayment.address,
        internalPubkey: envelopeContext.internalPubkey.toString('hex'),
        tapleafHash: envelopeTapLeafHash(envelopeContext.envelopeScript).toString('hex'),
        controlBlock: controlBlock.toString('hex'),
        dust: envelopeContext.dust,
        revealFee: envelopeContext.revealFee
    }
    if (commitTxid) record.commitTxid = commitTxid
    return record
}

function finishTwoStepCommit(build, result){
    const envelopeContext = build.envelopeContext
    const controlBlock = controlBlockFor(envelopeContext, this.network)
    result.carrierScripts = [envelopeContext.envelopeScript.toString('hex')]
    result.envelope = envelopeRecord(envelopeContext, null, 0, controlBlock)
}

function finishTwoStepReveal(build){
    const tx = build.twoStepSignedCommit
    const envelopeContext = build.twoStepEnvelopeContext
    const commitVout = build.twoStepCommitVout
    const commitTxid = tx.getId()
    const controlBlock = controlBlockFor(envelopeContext, this.network)
    const psbt = new bitcoin.Psbt({ network: this.network })
    psbt.addInput({
        hash: commitTxid,
        index: commitVout,
        sequence: build.utxoSequence,
        witnessUtxo: {
            script: envelopeContext.commitPayment.output,
            value: tx.outs[commitVout].value
        },
        tapInternalKey: envelopeContext.internalPubkey,
        tapLeafScript: [{
            leafVersion: TAPROOT_LEAF_VERSION,
            script: envelopeContext.envelopeScript,
            controlBlock
        }]
    })
    const revealChangeValue = envelopeContext.commitValue
        - envelopeContext.revealFee
        - (envelopeContext.revealPadNeeded ? this.outputFloor : 0)
    psbt.addOutput({ address: envelopeContext.revealChangeAddress, value: revealChangeValue })
    if (envelopeContext.revealPadNeeded){
        psbt.addOutput({ address: envelopeContext.revealChangeAddress, value: this.outputFloor })
    }
    const duplicateRecord = this.refuseDuplicateBuild(psbt, Date.now(), build.callReservations.scope)
    build.callReservations.buildTxid = duplicateRecord.txid
    build.callReservations.buildKey = duplicateRecord.buildKey
    const result = {
        psbt,
        encoding: Encoding.TAPROOT,
        carrierScripts: [envelopeContext.envelopeScript.toString('hex')],
        envelope: envelopeRecord(envelopeContext, commitTxid, commitVout, controlBlock)
    }
    if (build.envelopeDustMismatch){
        const { commitDust, revealDust, feeChange } = build.envelopeDustMismatch
        let direction = 'the reveal miner fee stays the same'
        if (feeChange > 0) direction = `${feeChange} satoshis becomes additional reveal miner fee`
        else if (feeChange < 0) direction = `the reveal miner fee is reduced by ${-feeChange} satoshis`
        result.warnings = [{ code: 'ENVELOPE_DUST_MISMATCH', message:
            `reveal dust ${revealDust} differs from commit envelope dust ${commitDust}; ${direction}` }]
    }
    return result
}

module.exports = { holdRevealRoom, prepareTwoStepReveal, finishTwoStepCommit, finishTwoStepReveal }
