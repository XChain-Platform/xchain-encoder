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

function delayedPreviousTransactions (encoder, delay) {
  const readPreviousTransaction = encoder.connector.getTransactionHex
  encoder.connector.getTransactionHex = async (txid) => {
    await new Promise(resolve => setTimeout(resolve, delay.value))
    return readPreviousTransaction(txid)
  }
}

function buildThreeInputPayment (encoder, utxos) {
  return create(encoder, {
    utxos,
    pubkey: PUB_HEX,
    customOutputs: [{ address: p2pkhAddr('doge'), value: '5000000' }],
    fee: 100000,
    change: p2pkhAddr('doge')
  })
}

function encoderWithDeadline (rawDeadline) {
  return new (require('../../../../src/XChainEncoder'))(
    'dogecoin-regtest', '', '', '', '', '', '',
    null, undefined, undefined, null, null, rawDeadline
  )
}

describe('create_tx aggregate build deadline', function () {
  this.timeout(2000)

  it('releases every claimed legacy input when sequential lookups exceed the deadline', async function () {
    const encoder = makeEncoder('doge')
    encoder.createTxDeadlineMs = 70
    const delay = { value: 30 }
    delayedPreviousTransactions(encoder, delay)
    const utxos = [
      makeUtxo('doge', 'p2pkh', 2000000),
      makeUtxo('doge', 'p2pkh', 2000000),
      makeUtxo('doge', 'p2pkh', 2000000)
    ]

    await assert.rejects(
      () => buildThreeInputPayment(encoder, utxos),
      err => err.xchainCode === 'BUILD_DEADLINE_EXCEEDED' && err.details.deadlineMs === 70
    )
    for (const utxo of utxos) {
      assert.strictEqual(encoder.isOutpointReserved(`${utxo.txid}:${utxo.vout}`, Date.now()), false)
    }

    delay.value = 2
    const result = await buildThreeInputPayment(encoder, utxos)
    assert.strictEqual(result.psbt.txInputs.length, 3)
    assert.ok(result.reservation)
  })

  it('uses a positive injected deadline and falls back for invalid values', function () {
    assert.strictEqual(encoderWithDeadline(25).createTxDeadlineMs, 25)
    for (const raw of [0, -1, 'bad']) {
      assert.strictEqual(
        encoderWithDeadline(raw).createTxDeadlineMs,
        150000,
        `invalid deadline ${raw} must keep the safe default`
      )
    }
  })
})
