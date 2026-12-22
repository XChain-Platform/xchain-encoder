/*********************************************************************
 *
 * Copyright (c) 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 ********************************************************************/

'use strict'

// The prelaunch guard admits a build by the address the decoder will name as its source.
const bitcoin = require('bitcoinjs-lib')
const coins = require('../coins')
const { parsePreviousTransaction } = require('../build/mweb_transaction')

function encoderCoin (encoder) {
    const networkKey = String(encoder && encoder.networkKey || '')
    const separator = networkKey.lastIndexOf('-')
    if (separator <= 0) return undefined
    return coins.FULL_NAME_TO_TICK[networkKey.slice(0, separator)]
}

// The decoder names an action's source from the output spent by input 0. Read that
// exact output from the built PSBT, never from params.pubkey, which may be a hex key.
function firstInputSource (psbt, encoder) {
    try {
        const psbtInput = psbt && psbt.data && psbt.data.inputs && psbt.data.inputs[0]
        const txInput = psbt && psbt.txInputs && psbt.txInputs[0]
        if (!psbtInput || !txInput) return null
        let script = psbtInput.witnessUtxo && psbtInput.witnessUtxo.script
        if (!script && Buffer.isBuffer(psbtInput.nonWitnessUtxo)) {
            const coin = encoderCoin(encoder)
            const txid = Buffer.from(txInput.hash).reverse().toString('hex')
            const previous = parsePreviousTransaction(
                psbtInput.nonWitnessUtxo.toString('hex'), coins.WIRE_FORMAT[coin], txid).tx
            const output = previous.outs[txInput.index]
            script = output && output.script
        }
        if (!Buffer.isBuffer(script)) return null
        return bitcoin.address.fromOutputScript(script, encoder.network)
    } catch (err) {
        return null
    }
}

// Read the key hash a chunk carrier script checks, in the one layout payload_encodings.js compiles.
function chunkKeyHashes (redeemScript) {
    const ops = bitcoin.script.decompile(redeemScript) || []
    const o = bitcoin.opcodes
    const tail = [o.OP_DROP, o.OP_DUP, o.OP_HASH160, null, o.OP_EQUALVERIFY, o.OP_CHECKSIG]
    if (ops.length !== 7 || typeof ops[0] === 'number' || typeof ops[4] === 'number' || ops[4].length !== 20) return []
    return tail.every((op, i) => op === null || ops[i + 1] === op) ? [Buffer.from(ops[4])] : []
}

// Read the x-only key an envelope leaf checks and hash it under both parities, as the decoder does.
function envelopeKeyHashes (leafScript) {
    const ops = bitcoin.script.decompile(leafScript) || []
    const key = ops[ops.length - 2]
    if (ops[ops.length - 1] !== bitcoin.opcodes.OP_CHECKSIG || !(key instanceof Uint8Array) || key.length !== 32) return []
    return [0x02, 0x03].map(parity => Buffer.from(bitcoin.crypto.hash160(Buffer.concat([Buffer.from([parity]), key]))))
}

// Name what input 0 reveals: the bytes of the commit it spends and the key hashes that can sign for it.
// Anything but a P2SH/P2WSH chunk or a two-step envelope leaf is not a reveal and yields null.
function revealOfInput (psbtInput, params) {
    if (psbtInput.redeemScript && psbtInput.nonWitnessUtxo) {
        return {
            commitHex: Buffer.from(psbtInput.nonWitnessUtxo).toString('hex'),
            keyHashes: chunkKeyHashes(psbtInput.redeemScript)
        }
    }
    if (psbtInput.witnessScript && typeof params.p2shHex === 'string' && params.p2shHex.length > 0) {
        return { commitHex: params.p2shHex, keyHashes: chunkKeyHashes(psbtInput.witnessScript) }
    }
    const commitHex = params.options && params.options.envelopeCommitHex
    if (commitHex && psbtInput.tapLeafScript) {
        return { commitHex, keyHashes: envelopeKeyHashes(psbtInput.tapLeafScript[0].script) }
    }
    return null
}

// Read the key hash a funding output pays: P2PKH, P2WPKH, or P2SH-P2WPKH through the commit input that spent it.
function fundingKeyHash (script, commitInput) {
    if (script.length === 25 && script.subarray(0, 3).toString('hex') === '76a914' &&
        script.subarray(23).toString('hex') === '88ac') return script.subarray(3, 23)
    if (script.length === 22 && script[0] === 0x00 && script[1] === 0x14) return script.subarray(2)
    const nested = Buffer.from(commitInput.script)
    if (script.length !== 23 || nested.length !== 23 || nested.subarray(0, 3).toString('hex') !== '160014') return null
    const spent = bitcoin.payments.p2sh({ redeem: { output: nested.subarray(1) } }).output
    return script.equals(spent) ? nested.subarray(3) : null
}

// Name the address that funded the commit a reveal spends, as the decoder attributes it: the output the
// commit's input 0 spends, only when the reveal's own key controls it. Null means no such funder was proved.
async function commitFunder (psbt, encoder, params) {
    try {
        const { hash } = psbt.txInputs[0]
        const reveal = revealOfInput(psbt.data.inputs[0], params)
        if (!reveal || reveal.keyHashes.length === 0) return null
        const wireFormat = coins.WIRE_FORMAT[encoderCoin(encoder)]
        const commitTxid = Buffer.from(hash).reverse().toString('hex')
        const commit = parsePreviousTransaction(reveal.commitHex, wireFormat, commitTxid).tx
        // Hold the caller's commit bytes to the transaction this input really spends.
        if (commit.getId() !== commitTxid) return null
        const commitInput = commit.ins[0]
        const fundingTxid = Buffer.from(commitInput.hash).reverse().toString('hex')
        const funding = parsePreviousTransaction(
            await encoder.connector.getTransactionHex(fundingTxid), wireFormat, fundingTxid).tx
        const script = Buffer.from(funding.outs[commitInput.index].script)
        const keyHash = fundingKeyHash(script, commitInput)
        if (!keyHash || !reveal.keyHashes.some(candidate => candidate.equals(keyHash))) return null
        return bitcoin.address.fromOutputScript(script, encoder.network)
    } catch (err) {
        return null
    }
}

module.exports = { encoderCoin, firstInputSource, commitFunder }
