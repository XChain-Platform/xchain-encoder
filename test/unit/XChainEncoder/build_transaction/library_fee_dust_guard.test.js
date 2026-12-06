// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict'

const {
  assert, TXID_A, makeSegwitUtxo, makeEncoder, TEST_ADDRESS
} = require('../../xchain_encoder/xchain_encoder_create_transaction.test/fixtures/transaction')
const { ParamTypeError } = require('../../../../src/build/errors')

function createWith (feePerKb, dust) {
  return makeEncoder().createTransaction(
    [makeSegwitUtxo(TXID_A, 0, 100000000)], TEST_ADDRESS, null,
    'test', null, 10000, false, null, TEST_ADDRESS,
    null, null, null, true, feePerKb, dust
  )
}

describe('XChainEncoder.createTransaction() library fee and dust validation', () => {
  it('rejects a NaN feePerKb', async () => {
    await assert.rejects(createWith(NaN, 546), (err) => {
      assert.ok(err instanceof ParamTypeError)
      assert.match(err.message, /feePerKb/)
      return true
    })
  })

  it('rejects a NaN dust', async () => {
    await assert.rejects(createWith(1000, NaN), (err) => {
      assert.ok(err instanceof ParamTypeError)
      assert.match(err.message, /dust/)
      return true
    })
  })

  it('builds with finite feePerKb and dust values', async () => {
    const result = await createWith(1000, 546)
    assert.ok(result.psbt)
  })
})
