// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

// A P2SH reveal attaches the caller's whole funding transaction to every leg, so
// those copies draw on the same per-build budget and request lease as fetched parents.

const assert = require('assert')
const crypto = require('node:crypto')
const bitcoin = require('bitcoinjs-lib')
const {
  resourceUsage, runWithRequestResources, withBuildResources
} = require('../../../../src/server/request_resources')
const { factory, DOGE, DOGE_ADDR } = require('./helpers')
const actions = require('../../../integration/helpers/actionFactory')
const { TXID_A, makeEncoder, makeUtxo } = factory

const PAYLOAD = actions.makeBroadcast('reveal leg budget '.repeat(90)).data

// Build the commit, then rebuild its unsigned transaction as the caller's p2shHex.
async function fundingTx (encoder) {
  const funding = await encoder.createTransaction(
    [makeUtxo(DOGE, TXID_A, 0, 100000000)], DOGE_ADDR, null, PAYLOAD, null, 100000, false, null,
    DOGE_ADDR, null, null, null, true, 0.00001
  )
  const tx = new bitcoin.Transaction()
  for (const input of funding.psbt.txInputs) tx.addInput(input.hash, input.index, input.sequence)
  for (const output of funding.psbt.txOutputs) tx.addOutput(output.script, output.value)
  return tx
}

function buildReveal (encoder, tx) {
  return encoder.createTransaction(
    [], DOGE_ADDR, null, PAYLOAD, null, 100000, false, null, DOGE_ADDR,
    tx.getId(), tx.toHex(), null, false, 0.00001
  )
}

function legCopies (psbt) {
  return psbt.data.inputs.filter((input) => input.nonWitnessUtxo).length
}

async function withEnv (name, value, fn) {
  const previous = process.env[name]
  process.env[name] = value
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  }
}

describe('previous transaction byte budgets for P2SH reveal legs', function () {
  it('refuses a P2SH reveal whose leg copies exceed the build byte budget', async () => {
    const tx = await fundingTx(makeEncoder(DOGE))
    const legs = legCopies((await buildReveal(makeEncoder(DOGE), tx)).psbt)
    assert.ok(legs > 1, `expected a multi-leg reveal, got ${legs}`)
    const budget = String(tx.byteLength() * legs - 1)
    await withEnv('ENCODER_MAX_PREV_TX_BYTES_PER_BUILD', budget, () => assert.rejects(
      buildReveal(makeEncoder(DOGE), tx),
      (err) => err.invalidParams === true && /previous-transaction byte budget/.test(err.message)
    ))
  })

  it('holds every P2SH reveal leg copy in the request lease until the build settles', async () => {
    const tx = await fundingTx(makeEncoder(DOGE))
    const encoder = makeEncoder(DOGE)
    const seen = []
    encoder.connector.getUnconfirmedAncestorPackage = async () => {
      seen.push(resourceUsage().prevTxBytes)
      return null
    }
    const reveal = await runWithRequestResources({ reservationScope: 'ip:client-a' }, () => {
      return withBuildResources(() => buildReveal(encoder, tx))
    })
    const legs = legCopies(reveal.psbt)
    assert.deepStrictEqual(seen, [tx.byteLength() * legs])
    assert.deepStrictEqual(resourceUsage(), { prevTxBytes: 0, psbtBytes: 0 })
  })

  it('refuses a P2SH reveal once the client share of the lease is spent', async () => {
    const tx = await fundingTx(makeEncoder(DOGE))
    const share = String(tx.byteLength() * 2 - 1)
    await withEnv('ENCODER_MAX_PREV_TX_BYTES_PER_CLIENT', share, () => assert.rejects(
      runWithRequestResources({ reservationScope: 'ip:client-a' }, () => {
        return withBuildResources(() => buildReveal(makeEncoder(DOGE), tx))
      }),
      (err) => err.xchainCode === 'PREV_TX_CLIENT_LIMIT'
    ))
    assert.deepStrictEqual(resourceUsage(), { prevTxBytes: 0, psbtBytes: 0 })
  })

  it('keeps an under-budget P2SH reveal PSBT byte-identical', async () => {
    const tx = await fundingTx(makeEncoder(DOGE))
    const reveal = await runWithRequestResources({ reservationScope: 'ip:client-a' }, () => {
      return withBuildResources(() => buildReveal(makeEncoder(DOGE), tx))
    })
    const digest = crypto.createHash('sha256').update(reveal.psbt.toHex()).digest('hex')
    // The digest of the same reveal on the code before reveal legs were charged.
    assert.strictEqual(digest, '1e35cde6c9a8d1a7d3cb85dd3b467fbf04b22ab034d1062dfb2e5c9389dc2599')
  })
})
