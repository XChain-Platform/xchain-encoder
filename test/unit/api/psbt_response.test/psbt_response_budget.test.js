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
const { psbtToBoundedHex } = require('../../../../src/api/psbt_response')
const { createJsonRpcController } = require('../../../../src/api/json_rpc_methods')
const { resourceUsage, runWithRequestResources } = require('../../../../src/server/request_resources')
const factory = require('../../../integration/helpers/utxoFactory')
const actions = require('../../../integration/helpers/actionFactory')
const { TXID_A, makeEncoder, makeLegacyUtxo, attachPrevTxs } = factory
const DOGE = 'dogecoin-regtest'
const DOGE_ADDR = factory.getTestAddress(DOGE)

describe('PSBT response byte budget', function () {
  it('refuses an oversized serialized PSBT before allocating its hex response', () => {
    const previous = process.env.ENCODER_MAX_PSBT_BYTES
    process.env.ENCODER_MAX_PSBT_BYTES = '8'
    try {
      assert.throws(
        () => psbtToBoundedHex({ toBuffer: () => Buffer.alloc(9) }, 'psbt'),
        (err) => err.invalidParams === true && /PSBT byte budget/.test(err.message)
      )
    } finally {
      if (previous === undefined) delete process.env.ENCODER_MAX_PSBT_BYTES
      else process.env.ENCODER_MAX_PSBT_BYTES = previous
    }
  })

  it('caps cumulative PSBT bytes across one request', async () => {
    const previous = process.env.ENCODER_MAX_PSBT_BYTES_PER_REQUEST
    process.env.ENCODER_MAX_PSBT_BYTES_PER_REQUEST = '12'
    try {
      await runWithRequestResources({ reservationScope: 'ip:client-a' }, async () => {
        psbtToBoundedHex({ toBuffer: () => Buffer.alloc(8) }, 'psbt')
        assert.throws(
          () => psbtToBoundedHex({ toBuffer: () => Buffer.alloc(8) }, 'psbt'),
          (err) => err.operational === true && err.xchainCode === 'PSBT_RESPONSE_LIMIT'
        )
      })
    } finally {
      if (previous === undefined) delete process.env.ENCODER_MAX_PSBT_BYTES_PER_REQUEST
      else process.env.ENCODER_MAX_PSBT_BYTES_PER_REQUEST = previous
    }
  })
})

describe('PSBT response byte budget across requests', function () {
  it('caps PSBT bytes held by overlapping responses', async () => {
    const previous = process.env.ENCODER_MAX_INFLIGHT_PSBT_BYTES
    process.env.ENCODER_MAX_INFLIGHT_PSBT_BYTES = '12'
    let releaseFirst
    let firstReserved
    const held = new Promise(resolve => { releaseFirst = resolve })
    const ready = new Promise(resolve => { firstReserved = resolve })
    const first = runWithRequestResources({ reservationScope: 'ip:client-a' }, async () => {
      psbtToBoundedHex({ toBuffer: () => Buffer.alloc(8) }, 'psbt')
      firstReserved()
      await held
    })
    try {
      await ready
      await runWithRequestResources({ reservationScope: 'ip:client-b' }, async () => {
        assert.throws(
          () => psbtToBoundedHex({ toBuffer: () => Buffer.alloc(8) }, 'psbt'),
          (err) => err.operational === true && err.xchainCode === 'PSBT_MEMORY_BUSY'
        )
      })
    } finally {
      releaseFirst()
      await first
      if (previous === undefined) delete process.env.ENCODER_MAX_INFLIGHT_PSBT_BYTES
      else process.env.ENCODER_MAX_INFLIGHT_PSBT_BYTES = previous
    }
  })
})

describe('create_tx previous-transaction lease', function () {
  it('create_tx charges previous-transaction copies to its build until serialization', async () => {
    const encoder = makeEncoder(DOGE)
    const utxo = makeLegacyUtxo(TXID_A, 0, 5000000)
    const parentBytes = Buffer.from(attachPrevTxs(encoder, [utxo], DOGE).get(TXID_A), 'hex').length
    const controller = createJsonRpcController({ encoder, NETWORK: DOGE })
    const params = () => ({
      utxos: [{ ...utxo }], pubkey: DOGE_ADDR, customOutputs: [], data: actions.makeSend().data,
      change: DOGE_ADDR, unconfirmed: false, options: { exactInputs: true }
    })
    const previous = process.env.ENCODER_MAX_INFLIGHT_PREV_TX_BYTES
    process.env.ENCODER_MAX_INFLIGHT_PREV_TX_BYTES = String(parentBytes - 1)
    try {
      await runWithRequestResources({ reservationScope: 'ip:client-a' }, async () => {
        await assert.rejects(controller.create_tx(params()), (err) => {
          return err.code === -32010 && err.data.reason === 'PREV_TX_MEMORY_BUSY'
        })
      })
      process.env.ENCODER_MAX_INFLIGHT_PREV_TX_BYTES = String(parentBytes)
      await runWithRequestResources({ reservationScope: 'ip:client-a' }, async () => {
        const result = await controller.create_tx(params())
        assert.strictEqual(typeof result.psbt, 'string')
        assert.strictEqual(resourceUsage().prevTxBytes, 0)
      })
    } finally {
      if (previous === undefined) delete process.env.ENCODER_MAX_INFLIGHT_PREV_TX_BYTES
      else process.env.ENCODER_MAX_INFLIGHT_PREV_TX_BYTES = previous
    }
  })
})
