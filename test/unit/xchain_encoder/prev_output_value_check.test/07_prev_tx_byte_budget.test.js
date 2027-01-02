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
const crypto = require('node:crypto')
const axios = require('axios')
const nodeQueries = require('../../../../src/build/blockchain_connector/node_queries')
const {
  resourceUsage, runWithRequestResources, withBuildResources
} = require('../../../../src/server/request_resources')
const { factory, DOGE, LTC, DOGE_ADDR } = require('./helpers')
const actions = require('../../../integration/helpers/actionFactory')
const { TXID_A, makeEncoder, makeLegacyUtxo, makeSegwitUtxo, attachPrevTxs } = factory
const LTC_ADDR = factory.getTestAddress(LTC)

function buildExact (encoder, utxos, address = DOGE_ADDR, attachPrevTx = false) {
  return encoder.createTransaction(
    utxos, address, null, actions.makeSend().data, null, 100000, false, null, address,
    null, null, null, true, 0.00001, null, null, attachPrevTx, null, { exactInputs: true }
  )
}

function restoreEnv (name, previous) {
  if (previous === undefined) delete process.env[name]
  else process.env[name] = previous
}

describe('previous transaction byte budgets', function () {
  it('refuses one previous transaction above the parent byte budget', async () => {
    const encoder = makeEncoder(DOGE)
    const utxo = makeLegacyUtxo(TXID_A, 0, 5000000)
    const parents = attachPrevTxs(encoder, [utxo], DOGE)
    const parentBytes = Buffer.from(parents.get(TXID_A), 'hex').length
    const name = 'ENCODER_MAX_PREV_TX_BYTES'
    const previous = process.env[name]
    process.env[name] = String(parentBytes - 1)
    try {
      await assert.rejects(
        buildExact(encoder, [utxo]),
        (err) => err.invalidParams === true && /previous transaction.*exceeds the byte budget/.test(err.message)
      )
    } finally {
      restoreEnv(name, previous)
    }
  })

  it('refuses cumulative copies of one parent before the build exceeds its byte budget', async () => {
    const encoder = makeEncoder(DOGE)
    const utxos = [
      makeLegacyUtxo(TXID_A, 0, 5000000),
      makeLegacyUtxo(TXID_A, 1, 5000000)
    ]
    const parents = attachPrevTxs(encoder, utxos, DOGE)
    const parentBytes = Buffer.from(parents.get(TXID_A), 'hex').length
    const name = 'ENCODER_MAX_PREV_TX_BYTES_PER_BUILD'
    const previous = process.env[name]
    process.env[name] = String(parentBytes * 2 - 1)
    try {
      await assert.rejects(
        buildExact(encoder, utxos),
        (err) => err.invalidParams === true && /previous-transaction byte budget/.test(err.message)
      )
    } finally {
      restoreEnv(name, previous)
    }
  })
})

describe('previous transaction byte budgets for segwit and unchanged builds', function () {
  it('applies the cumulative byte budget to segwit attachPrevTx copies', async () => {
    const encoder = makeEncoder(LTC)
    const utxos = [
      makeSegwitUtxo(TXID_A, 0, 5000000),
      makeSegwitUtxo(TXID_A, 1, 5000000)
    ]
    const parents = attachPrevTxs(encoder, utxos, LTC)
    const parentBytes = Buffer.from(parents.get(TXID_A), 'hex').length
    const name = 'ENCODER_MAX_PREV_TX_BYTES_PER_BUILD'
    const previous = process.env[name]
    process.env[name] = String(parentBytes * 2 - 1)
    try {
      await assert.rejects(
        buildExact(encoder, utxos, LTC_ADDR, true),
        (err) => err.invalidParams === true && /previous-transaction byte budget/.test(err.message)
      )
    } finally {
      restoreEnv(name, previous)
    }
  })

  it('keeps an under-budget PSBT byte-identical', async () => {
    const utxo = makeLegacyUtxo(TXID_A, 0, 5000000)
    const encoder = makeEncoder(DOGE)
    attachPrevTxs(encoder, [utxo], DOGE)
    const actual = await runWithRequestResources({ reservationScope: 'ip:client-a' }, () => {
      return withBuildResources(async () => (await buildExact(encoder, [{ ...utxo }])).psbt.toHex())
    })
    // The digest of the same build on the code before any byte budget existed.
    const unbudgeted = 'f0b90a7e1c2da4d08528903593df8f2be4464e6be7d7e887f5d9c37acfeaae09'
    assert.strictEqual(crypto.createHash('sha256').update(actual).digest('hex'), unbudgeted)
  })
})

describe('previous transaction byte budgets under concurrency', function () {
  it('admits concurrent ordinary builds fetched through the node connector', async () => {
    const utxos = Array.from({ length: 20 }, (_, index) => makeLegacyUtxo(TXID_A, index, 5000000))
    const parents = attachPrevTxs(makeEncoder(DOGE), utxos, DOGE)
    const originalPost = axios.post
    const node = { url: 'http://127.0.0.1:1', rpcUser: 'user', rpcPassword: 'pass' }
    axios.post = async (url, data) => {
      await new Promise((resolve) => setTimeout(resolve, 30))
      return { data: { result: { hex: parents.get(data.params[0]) } } }
    }
    try {
      const results = await runWithRequestResources({ reservationScope: 'ip:client-a' }, () => {
        return Promise.allSettled(utxos.map((utxo) => {
          const encoder = makeEncoder(DOGE)
          encoder.connector.getTransactionHex = (txid) => nodeQueries.getTransactionHex.call(node, txid)
          return withBuildResources(() => buildExact(encoder, [{ ...utxo }]))
        }))
      })
      const refused = results.filter((result) => result.status === 'rejected')
      assert.deepStrictEqual(refused.map((result) => result.reason.message), [])
      assert.deepStrictEqual(resourceUsage(), { prevTxBytes: 0, psbtBytes: 0 })
    } finally {
      axios.post = originalPost
    }
  })
})
