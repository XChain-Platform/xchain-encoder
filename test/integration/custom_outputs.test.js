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
 * Category E: Custom Outputs (COINPAY Integration)
 *
 * Verifies that custom outputs (native coin payment outputs for COINPAY)
 * are correctly added to PSBTs alongside ACTION data.
 */

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const {
  TXID_A,
  makeUtxo,
  makeEncoder,
  getTestAddress
} = require('./helpers/utxoFactory')
const actions = require('./helpers/actionFactory')

const NETWORK = 'dogecoin-regtest'
// P2SH/P2WSH is a two-transaction flow. The funding (phase-1) tx creates the
// P2SH data outputs; the reveal (phase-2) tx spends them and is the tx the
// indexer reads as the action. customOutputs are therefore EMITTED on the
// reveal only, with their total FOLDED into the first funding output so the
// reveal can pay them. Asserting the custom output on the funding tx
// contradicts that contract, and an assertion of that shape can only pass
// against an encoder that lacks the fold.
const CUSTOM_VALUE = 100000

// Rebuilds the funding tx from the PSBT without a private key: the encoder
// only reads p2shHex's outputs by index, and the unsigned serialization
// already yields a stable txid for the reveal's input.
function unsignedTxFrom (psbt) {
  const tx = new bitcoin.Transaction()
  for (const input of psbt.txInputs) tx.addInput(input.hash, input.index, input.sequence)
  for (const output of psbt.txOutputs) tx.addOutput(output.script, output.value)
  return tx
}

async function buildFunding (encoder, address, customOutputs) {
  const utxo = makeUtxo(NETWORK, TXID_A, 0, 100000000)
  const action = actions.makeIssueFull('BIGTOKEN')
  // Each probe respends the one fixture input on the same encoder.
  encoder.clearReservations()
  return await encoder.createTransaction(
    [utxo], address, customOutputs && customOutputs.map(o => ({ ...o })),
    action.data, null, 10000, false, null, address,
    null, null, null, true, 0.00001
  )
}

describe('Category E: Custom Outputs (COINPAY Integration)', () => {

  describe('E-1: Custom outputs added with correct address and value', () => {
    it('includes both custom outputs in PSBT', async () => {
      const encoder = makeEncoder(NETWORK)
      const address = getTestAddress(NETWORK)
      const utxo = makeUtxo(NETWORK, TXID_A, 0, 100000000)
      const action = actions.makeSend()

      const customOutputs = [
        { address: address, value: '500000' },
        { address: address, value: '300000' }
      ]

      const result = await encoder.createTransaction(
        [utxo], address, customOutputs,
        action.data, null, 10000, false, null, address,
        null, null, null, true, 0.00001
      )

      const outputs = result.psbt.txOutputs
      // Should have: OP_RETURN (0) + 2 custom + 1 change = 4 outputs
      assert.strictEqual(outputs.length, 4)

      const customValues = outputs.filter(o =>
        o.value === 500000n || o.value === 300000n
      )
      assert.strictEqual(customValues.length, 2)
    })
  })
})

describe('Category E: Custom Outputs (COINPAY Integration)', () => {

  describe('E-2: Custom outputs affect change calculation', () => {
    it('custom output value is deducted from change', async () => {
      const encoder = makeEncoder(NETWORK)
      const address = getTestAddress(NETWORK)
      const utxo = makeUtxo(NETWORK, TXID_A, 0, 100000000)
      const action = actions.makeSend()
      const fee = 10000

      // Without custom outputs
      const resultNoCustom = await encoder.createTransaction(
        [utxo], address, null,
        action.data, null, fee, false, null, address,
        null, null, null, true, 0.00001
      )

      // With custom output of 500000 sats. Same input on purpose: release the
      // first build's reservation so this is a comparison, not a double-spend.
      encoder.clearReservations()
      const customOutputs = [{ address: address, value: '500000' }]
      const resultWithCustom = await encoder.createTransaction(
        [utxo], address, customOutputs,
        action.data, null, fee, false, null, address,
        null, null, null, true, 0.00001
      )

      const changeNoCustom = resultNoCustom.psbt.txOutputs
        .reduce((max, o) => o.value > max ? o.value : max, 0)
      const changeWithCustom = resultWithCustom.psbt.txOutputs
        .reduce((max, o) => o.value > max ? o.value : max, 0)

      // On Dogecoin a 500000-koinu payment sits under the 0.01 DOGE soft dust limit, so
      // its fee carries the whole 1000000 limit on top of the 100000 base fee floor.
      // The build without it pays the same base floor, so change drops by the payment
      // plus the whole soft-dust surcharge.
      assert.strictEqual(changeNoCustom - changeWithCustom, 500000n + 1000000n,
        'change should decrease by the custom output value plus its soft-dust surcharge')
    })
  })
})

describe('Category E: Custom Outputs (COINPAY Integration)', () => {

  describe('E-3: Non-array customOutputs ignored', () => {
    it('object instead of array is silently skipped', async () => {
      const encoder = makeEncoder(NETWORK)
      const address = getTestAddress(NETWORK)
      const utxo = makeUtxo(NETWORK, TXID_A, 0, 100000000)
      const action = actions.makeSend()

      const result = await encoder.createTransaction(
        [utxo], address, { address: address, value: 1000 },
        action.data, null, 10000, false, null, address,
        null, null, null, true, 0.00001
      )

      // Should only have OP_RETURN + change = 2 outputs
      assert.strictEqual(result.psbt.txOutputs.length, 2)
    })

    it('null customOutputs is silently skipped', async () => {
      const encoder = makeEncoder(NETWORK)
      const address = getTestAddress(NETWORK)
      const utxo = makeUtxo(NETWORK, TXID_A, 0, 100000000)
      const action = actions.makeSend()

      const result = await encoder.createTransaction(
        [utxo], address, null,
        action.data, null, 10000, false, null, address,
        null, null, null, true, 0.00001
      )

      assert.strictEqual(result.psbt.txOutputs.length, 2)
    })
  })
})

describe('Category E: Custom Outputs (COINPAY Integration)', () => {

  describe('E-4: Custom outputs + P2SH ACTION payload', () => {
    it('funding tx carries the P2SH data outputs and folds the custom-output value in', async () => {
      const encoder = makeEncoder(NETWORK)
      const address = getTestAddress(NETWORK)

      const withCustom = await buildFunding(encoder, address, [{ address, value: String(CUSTOM_VALUE) }])
      const withoutCustom = await buildFunding(encoder, address, null)

      assert.strictEqual(withCustom.encoding, 'P2SH')
      assert.strictEqual(withoutCustom.encoding, 'P2SH')

      // Same output SHAPE either way: the custom output is not emitted here.
      assert.strictEqual(withCustom.psbt.txOutputs.length, withoutCustom.psbt.txOutputs.length,
        'funding tx must not gain an output for a reveal-side customOutput')
      assert.ok(!withCustom.psbt.txOutputs.some(o => o.value === BigInt(CUSTOM_VALUE)),
        'the custom output belongs on the reveal, not on the funding tx')

      // The first funding output carries the folded value on top of a dust-floored
      // base (plus the reveal's miner fee for the bytes that output adds), so the
      // reveal can pay it. A lone leg is no longer padded to the output floor
      // before the fold, a pad the reveal could only leave to the miner, so the
      // leg is checked against the custom value plus dust, and against the
      // output floor it must still clear as an output of its own.
      const firstLeg = BigInt(withCustom.psbt.txOutputs[0].value)
      const required = BigInt(CUSTOM_VALUE + encoder.dustAmount)
      assert.ok(firstLeg >= required,
        `first funding output should carry >= ${required}, carried ${firstLeg}`)
      assert.ok(firstLeg >= BigInt(encoder.outputFloor),
        `first funding output ${firstLeg} is under the output floor ${encoder.outputFloor}`)
      // The no-custom leg holds the output-floor base plus change headroom; stacking
      // the custom value on top of that base is the pad the reveal burned.
      const withoutLeg = BigInt(withoutCustom.psbt.txOutputs[0].value)
      assert.ok(firstLeg < withoutLeg + BigInt(CUSTOM_VALUE),
        `first funding output ${firstLeg} stacks the custom value on the padded base (${withoutLeg})`)
    })
  })
})

describe('Category E: Custom Outputs (COINPAY Integration)', () => {
  describe('E-4: Custom outputs + P2SH ACTION payload', () => {

    it('reveal tx emits the custom output alongside the ACTION data', async () => {
      const encoder = makeEncoder(NETWORK)
      const address = getTestAddress(NETWORK)
      const action = actions.makeIssueFull('BIGTOKEN')

      const funding = await buildFunding(encoder, address, [{ address, value: String(CUSTOM_VALUE) }])
      const fundingTx = unsignedTxFrom(funding.psbt)

      const reveal = await encoder.createTransaction(
        [], address, [{ address, value: String(CUSTOM_VALUE) }],
        action.data, null, 10000, false, null, address,
        fundingTx.getId(), fundingTx.toHex(), null, false, 0.00001
      )

      assert.strictEqual(reveal.encoding, 'P2SH')
      // The reveal spends every P2SH data output the funding tx created.
      assert.strictEqual(reveal.psbt.txInputs.length, funding.psbt.txOutputs.length - 1,
        'reveal should spend exactly the funding tx data outputs (all but change)')

      const customOut = reveal.psbt.txOutputs.find(o => o.value === BigInt(CUSTOM_VALUE))
      assert.ok(customOut, 'custom output should be present on the reveal')
      assert.strictEqual(
        bitcoin.address.fromOutputScript(customOut.script, encoder.network),
        address)

      // Paid exactly once across the pair.
      assert.strictEqual(reveal.psbt.txOutputs.filter(o => o.value === BigInt(CUSTOM_VALUE)).length, 1)
    })
  })
})

describe('Category E: Custom Outputs (COINPAY Integration)', () => {

  describe('Empty customOutputs array', () => {
    it('empty array produces no extra outputs', async () => {
      const encoder = makeEncoder(NETWORK)
      const address = getTestAddress(NETWORK)
      const utxo = makeUtxo(NETWORK, TXID_A, 0, 100000000)
      const action = actions.makeSend()

      const result = await encoder.createTransaction(
        [utxo], address, [],
        action.data, null, 10000, false, null, address,
        null, null, null, true, 0.00001
      )

      assert.strictEqual(result.psbt.txOutputs.length, 2)
    })
  })
})
