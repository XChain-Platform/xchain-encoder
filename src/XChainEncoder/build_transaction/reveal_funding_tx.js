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
 * This file reads the commit a P2SH or P2WSH reveal spends and the key that signed it
 *
 ********************************************************************/

const bitcoin = require('bitcoinjs-lib');
const { assertRevealFundingTxMatches, resolveCallerHash160, revealKeyForm } = require('../request_resolution.js')
const { fetchPrevTx, wireFormatFor } = require('./selected_inputs.js')
const { logger } = require('../constants.js')
const { ParamTypeError } = require('../../build/errors')

// Decode the reveal's funding transaction; well-formed hex that does not decode is the caller's fault, as in broadcast_tx.
function parseFundingTx(p2shHex){
    try {
        return bitcoin.Transaction.fromHex(p2shHex)
    } catch {
        throw new ParamTypeError('p2shHex is not a parseable transaction')
    }
}

// Read the reveal's funding transaction once, and price the reveal by the key that signed
// it, whichever form of the caller identity this call names.
function loadFundingTx(build){
    const { p2shHash, p2shHex, pubkey, compressedPubKey, preparedData } = build
    if (!p2shHex || build.p2shTx) return
    const p2shTx = parseFundingTx(p2shHex)
    const txidFirstInput = p2shTx.getId()
    assertRevealFundingTxMatches(p2shHash, txidFirstInput)
    Object.assign(preparedData, revealKeyForm(pubkey, p2shTx, compressedPubKey))
    Object.assign(build, { p2shTx, txidFirstInput })
}

// Refuse a P2WSH reveal once the signed commit shows the caller's key is uncompressed. A
// caller that builds its reveal before broadcasting the commit still holds its coins.
function assertP2wshKeyRelays(preparedData){
    if (preparedData["pubkeyLength"] !== 65) return
    throw new ParamTypeError('P2WSH reveal cannot be signed with an uncompressed public key, which the commit inputs show: ' +
        'nodes will not relay it; build the commit again with P2SH')
}

// Bound the node reads a caller-supplied commit can ask for.
const MAX_UNSIGNED_INPUT_READS = 20

// Whether an unsigned commit input rules out a broadcastable reveal by an uncompressed key: it
// spends the caller's own P2WPKH coins, or an output whose signature will change the commit txid.
function* unsignedInputSettlesReveal(build){
    const unsigned = build.p2shTx.ins.filter(({ script, witness }) => script.length === 0 && witness.length === 0)
    if (this.network.supportsSegwit === false) return unsigned.length > 0
    const callerHash = resolveCallerHash160(build.pubkey)
    for (const input of unsigned.slice(0, MAX_UNSIGNED_INPUT_READS)){
        const script = yield* readSpentScript.call(this, input)
        if (!script) return false
        if (!this.isSegwitUTXO({ scriptPubKey: script.toString('hex') })) return true
        if (script.length === 22 && script[0] === 0 && script.subarray(2).equals(callerHash)) return true
    }
    return false
}

// Read the output script a commit input spends, or null when the node cannot supply it.
function* readSpentScript(input){
    const txid = Buffer.from(input.hash).reverse().toString('hex')
    try {
        const { tx } = yield* fetchPrevTx(this.connector, txid, new Map(), wireFormatFor(this.networkKey))
        return Buffer.from(tx.outs[input.index].script)
    } catch (err) {
        logger.warn(`Reveal key form left open: commit input ${txid} could not be read: ${err.message}`)
        return null
    }
}

module.exports = { loadFundingTx, assertP2wshKeyRelays, unsignedInputSettlesReveal }
