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
const { assertRevealFundingTxMatches, revealPubkeyLength } = require('../request_resolution.js')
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
    const { p2shHash, p2shHex, pubkey, preparedData } = build
    if (!p2shHex || build.p2shTx) return
    const p2shTx = parseFundingTx(p2shHex)
    const txidFirstInput = p2shTx.getId()
    assertRevealFundingTxMatches(p2shHash, txidFirstInput)
    preparedData["pubkeyLength"] = revealPubkeyLength(pubkey, p2shTx)
    Object.assign(build, { p2shTx, txidFirstInput })
}

// Refuse a P2WSH reveal once the signed commit shows the caller's key is uncompressed. A
// caller that builds its reveal before broadcasting the commit still holds its coins.
function assertP2wshKeyRelays(preparedData){
    if (preparedData["pubkeyLength"] !== 65) return
    throw new ParamTypeError('P2WSH reveal cannot be signed with an uncompressed public key, which the commit inputs show: ' +
        'nodes will not relay it; build the commit again with P2SH')
}

module.exports = { loadFundingTx, assertP2wshKeyRelays }
