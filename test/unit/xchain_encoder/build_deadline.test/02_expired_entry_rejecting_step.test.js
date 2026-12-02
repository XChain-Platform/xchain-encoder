// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

const assert = require('assert')
const {
  PUB_HEX, p2pkhAddr, makeUtxo, makeEncoder, create
} = require('../build_correctness.test/helpers/build_fixture')

function buildPayment (encoder, utxo) {
  return create(encoder, {
    utxos: [utxo],
    pubkey: PUB_HEX,
    customOutputs: [{ address: p2pkhAddr('doge'), value: '5000000' }],
    fee: 100000,
    change: p2pkhAddr('doge')
  })
}

function rejectAfterDeadline (encoder) {
  encoder.connector.getTransactionHex = () => {
    const end = Date.now() + 80
    while (Date.now() < end) {}
    return new Promise((_, reject) => setTimeout(() => reject(new Error('node unavailable')), 10))
  }
}

describe('create_tx aggregate build deadline', function () {
  this.timeout(2000)

  it('handles a rejecting step when the deadline expired before the wait began', async function () {
    const encoder = makeEncoder('doge')
    encoder.createTxDeadlineMs = 40
    const utxo = makeUtxo('doge', 'p2pkh', 6000000)
    const unhandled = []
    const listener = reason => { unhandled.push(reason) }
    process.on('unhandledRejection', listener)
    rejectAfterDeadline(encoder)

    try {
      await assert.rejects(
        () => buildPayment(encoder, utxo),
        err => err.xchainCode === 'BUILD_DEADLINE_EXCEEDED'
      )
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.deepStrictEqual(unhandled, [])
      assert.strictEqual(encoder.isOutpointReserved(`${utxo.txid}:${utxo.vout}`, Date.now()), false)
    } finally {
      process.removeListener('unhandledRejection', listener)
    }
  })
})
