// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// A Dogecoin P2SH commit funded at the quiet low rate stays revealable when the rate
// steps before its reveal: the reveal keeps a value output and pays what its legs were
// funded for, as long as the node still takes that.

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const { PUBKEY_BUF, TXID_A, makeEncoder, makeUtxo, attachPrevTxs, getTestAddress } = require('../../integration/helpers/utxoFactory')
const CryptoNetworks = require('../../../src/build/crypto_networks')

const NETWORK = 'dogecoin-mainnet'
const PAYLOAD = 'SEND|0|XCP|1|' + 'a'.repeat(110)
const QUIET = { bytes: 18146, base: 0.01002762 }
const FLOOR = 1000000n

function encoderWith (state) {
  const encoder = makeEncoder(NETWORK)
  const utxo = makeUtxo(NETWORK, TXID_A, 0, 1000000000)
  utxo.scriptPubKey = bitcoin.payments.p2pkh({ pubkey: PUBKEY_BUF, network: CryptoNetworks.getBitcoinJsNetwork(NETWORK) }).output.toString('hex')
  attachPrevTxs(encoder, [utxo], NETWORK)
  Object.assign(encoder.connector, {
    getNetworkInfo: async () => ({ relayfee: 0.001 }),
    getMempoolInfo: async () => {
      if (state.bytes === undefined) throw new Error('no answer')
      return { bytes: state.bytes, mempoolminfee: 0 }
    },
    getFeePerKilobyte: async target => {
      if (target !== 12) return 0.5072055
      if (state.base === undefined) throw new Error('no estimate')
      return state.base
    }
  })
  return { encoder, utxo }
}

// Builds the commit under `first`, then the reveal under `second`.
async function commitThenReveal (first, second, { feePerKb = null, revealFeePerKb = feePerKb } = {}) {
  const state = { ...first }
  const { encoder, utxo } = encoderWith(state)
  const address = getTestAddress(NETWORK)
  const build = (utxos, hash, hex, rate) => encoder.createTransaction(utxos, address, null, PAYLOAD, null, null, false,
    'P2SH', address, hash, hex, null, true, rate)
  const commit = bitcoin.Transaction.fromBuffer((await build([utxo], null, null, feePerKb)).psbt.data.getTransaction())
  Object.assign(state, { bytes: undefined, base: undefined }, second)
  const reveal = await build([], commit.getId(), commit.toHex(), revealFeePerKb)
  const legs = BigInt(commit.outs[0].value)
  const outputs = reveal.psbt.txOutputs.map(o => BigInt(o.value))
  return { legs, kept: outputs.filter(v => v > 0n), fee: legs - outputs.reduce((a, v) => a + v, 0n) }
}

const LOW = 1003000
const STEPPED = { feePerKb: LOW, revealFeePerKb: null }

describe('Dogecoin reveal when the picked rate steps after the commit', function () {
  for (const [name, second] of [
    ['the mempool fills past one block', { bytes: 750001, base: QUIET.base }],
    ['the mempool stops answering', { base: QUIET.base }],
    ['the 12-block rate goes missing', { bytes: QUIET.bytes }]
  ]) {
    it('keeps a value output when ' + name, async function () {
      const { legs, kept, fee } = await commitThenReveal(QUIET, second, STEPPED)
      assert.deepStrictEqual(kept, [FLOOR])
      assert.strictEqual(fee, legs - FLOOR)
    })
  }

  it('returns the surplus when the rate falls after the commit', async function () {
    const { kept, fee } = await commitThenReveal({ bytes: 5000000, base: QUIET.base }, QUIET, { revealFeePerKb: LOW })
    assert.ok(kept.length === 1 && kept[0] > FLOOR * 10n, String(kept))
    assert.strictEqual(fee, (await commitThenReveal(QUIET, QUIET, { feePerKb: LOW })).fee)
  })

  it('leaves a named rate alone', async function () {
    const named = await commitThenReveal(QUIET, { bytes: 5000000 }, { feePerKb: 3000000 })
    assert.deepStrictEqual(named, await commitThenReveal(QUIET, QUIET, { feePerKb: 3000000 }))
  })
})
