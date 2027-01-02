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
 * A Dogecoin build with a payment under the soft-dust limit pays the dust-amount
 * base fee floor plus the soft-dust relay surcharge. The one-phase path had
 * compared the floor against a fee that already carried the surcharge. Once
 * that floor was corrected, the reveal path counted the carried surcharge a
 * second time. Both paths must keep the same fee and return sweepable surplus.
 */

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const {
  TXID_A,
  makeUtxo,
  makeEncoder,
  getTestAddress
} = require('../integration/helpers/utxoFactory')
const { floorEstimatedFee } = require('../../src/XChainEncoder/build_transaction/fee_settlement.js')

const DOGE = 'dogecoin-regtest'
const BTC = 'bitcoin-regtest'
const SURCHARGE = 1000000
const DATA = 'SEND|0|X|1|a'
const P2SH_DATA = 'x'.repeat(500)
const INPUT_VALUE = 100000000

async function buildFee (networkKey, paymentValue) {
  const encoder = makeEncoder(networkKey)
  const address = getTestAddress(networkKey)
  const utxo = makeUtxo(networkKey, TXID_A, 0, INPUT_VALUE)
  const result = await encoder.createTransaction(
    [utxo], address, [{ address, value: paymentValue }],
    DATA, null, null, false, 'OP_RETURN', address,
    null, null, null, true, 1000
  )
  let paid = 0
  for (const o of result.psbt.txOutputs) paid += Number(o.value)
  return { fee: INPUT_VALUE - paid, size: result.psbt.data.globalMap.unsignedTx.toBuffer().length }
}

async function buildP2shRevealFee (paymentValue, payload = P2SH_DATA) {
  const encoder = makeEncoder(DOGE)
  const address = getTestAddress(DOGE)
  const outputs = () => [{ address, value: paymentValue }]
  const funding = await encoder.createTransaction(
    [makeUtxo(DOGE, TXID_A, 0, INPUT_VALUE)], address, outputs(),
    payload, null, null, false, 'P2SH', address,
    null, null, null, true, 1000
  )
  const fundingTx = bitcoin.Transaction.fromBuffer(
    funding.psbt.data.globalMap.unsignedTx.toBuffer()
  )
  const reveal = await encoder.createTransaction(
    [], address, outputs(), payload, null, null, false, 'P2SH', address,
    fundingTx.getId(), fundingTx.toHex(), null, true, 1000
  )
  const revealTx = bitcoin.Transaction.fromBuffer(
    reveal.psbt.data.globalMap.unsignedTx.toBuffer()
  )
  let spent = 0
  for (const input of revealTx.ins) spent += Number(fundingTx.outs[input.index].value)
  let paid = 0
  for (const output of revealTx.outs) paid += Number(output.value)
  return {
    fee: spent - paid,
    outputFloor: encoder.outputFloor,
    revealTx,
    fundingTx,
    spent
  }
}

describe('soft-dust build keeps the relay minimum under the surcharge', () => {
  const build = (estimatedFee, over = {}) =>
    ({ estimatedFee, estimatedTxSize: 300, relayFeePerKb: 0.001, softDustSurcharge: 0, ...over })

  it('unit: floorEstimatedFee lifts a surcharged fee to the relay minimum plus the surcharge', () => {
    const b = build(1000001, { requestedFee: 1, softDustSurcharge: SURCHARGE })
    floorEstimatedFee.call({}, b)
    assert.strictEqual(b.estimatedFee, 1030000)
    assert.deepStrictEqual(b.relayFloorRaise, { from: 1000001, to: 1030000 })
  })

  it('unit: no surcharge keeps the plain relay minimum', () => {
    const b = build(5)
    floorEstimatedFee.call({}, b)
    assert.strictEqual(b.estimatedFee, 30000)
  })

  it('unit: a fee over the relay minimum is left alone, however far under the dust amount', () => {
    const b = build(30001, { requestedFee: 30001 })
    floorEstimatedFee.call({}, b)
    assert.strictEqual(b.estimatedFee, 30001)
    assert.strictEqual(b.relayFloorRaise, undefined)
  })

  for (const value of [100000, 999999]) {
    it(`DOGE payment of ${value} pays its size plus the surcharge`, async () => {
      assert.strictEqual((await buildFee(DOGE, value)).fee, (await buildFee(DOGE, 1000000)).fee + SURCHARGE)
    })
  }

  it('DOGE payment of 1000000 (no surcharge) pays its size', async () => {
    const { fee, size } = await buildFee(DOGE, 1000000)
    assert.ok(fee > size && fee < 2.5 * size, `fee ${fee} for ${size} unsigned bytes`)
  })

  it('a non-DOGE network pays no surcharge', async () => {
    const { fee, size } = await buildFee(BTC, 100000)
    assert.ok(fee > size && fee < 2.5 * size, `fee ${fee} for ${size} unsigned bytes`)
  })
})

describe('soft-dust surcharge across one-phase and P2SH reveal builds', () => {
  for (const paymentValue of [100000, 999999, 1000000]) {
    it(`adds the same surcharge once and returns reveal surplus for payment ${paymentValue}`, async () => {
      const surcharge = paymentValue < SURCHARGE ? SURCHARGE : 0
      const onePhase = await buildFee(DOGE, paymentValue)
      const reveal = await buildP2shRevealFee(paymentValue)
      assert.strictEqual(onePhase.fee, (await buildFee(DOGE, 1000000)).fee + surcharge)
      assert.strictEqual(reveal.fee, (await buildP2shRevealFee(1000000)).fee + surcharge)

      const sweep = reveal.revealTx.outs.slice(2).reduce((sum, output) => sum + Number(output.value), 0)
      assert.ok(sweep >= reveal.outputFloor, `the surplus ${sweep} returns to the caller`)
      assert.strictEqual(reveal.spent, paymentValue + sweep + reveal.fee)
    })
  }
})

describe('single-chunk P2SH reveal with a custom output', () => {
  // One chunk, so one funding leg: the leg pad must not leave a sub-floor surplus that is burned.
  const ONE_CHUNK = 'y'.repeat(300)
  for (const paymentValue of [100000, 999999, 1000000]) {
    it(`keeps at most the base fee plus surcharge for payment ${paymentValue}`, async () => {
      const dust = 100000
      const reveal = await buildP2shRevealFee(paymentValue, ONE_CHUNK)
      assert.strictEqual(reveal.revealTx.ins.length, 1, 'single leg')
      const surcharge = paymentValue < SURCHARGE ? SURCHARGE : 0
      const maxFee = dust + surcharge + 50000
      const burned = reveal.fee // swept surplus is an output, so the fee is exactly what the miner keeps
      assert.ok(burned <= maxFee, `burned ${burned} over ${maxFee} (fee ${reveal.fee})`)
    })
  }
})
