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

module.exports = { encoderCoin, firstInputSource }
