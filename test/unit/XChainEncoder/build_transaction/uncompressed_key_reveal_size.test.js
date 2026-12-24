// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// A P2SH reveal input pushes the source public key, which is 65 bytes for an uncompressed
// key. These tests sign real commit and reveal pairs and hold the estimates to their size.

'use strict'

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const F = require('../../../helpers/psbt_build_fixtures')
const TxSizeEstimator = require('../../../../src/build/tx_size_estimator')

const SIG_PUSH_JITTER = 3 // a 72-byte signature push is assumed; low-S DER can be a few bytes shorter
const DER_MARGIN = 8      // the per-input margin the reveal estimates already carry

// `relay` is the coin's minimum relay rate and `rate` a higher one, both in base units per kB.
const COINS = [
  { network: 'bitcoin-regtest', funding: 50000000, relay: 1000, rate: 20000 },
  { network: 'dogecoin-regtest', funding: 100000000000, relay: 100000, rate: 5000000 }
]
const PAYLOADS = { 'one chunk': 300, 'eight chunks': 3600 }

function keyFor (compressed) {
  const pair = F.ECPair.fromPrivateKey(F.PRIVATE_KEY, { compressed })
  const publicKey = Buffer.from(pair.publicKey)
  return { publicKey, hex: publicKey.toString('hex'), sign: (hash) => Buffer.from(pair.sign(hash)) }
}

// Push the signature, the key and the redeem script, as a wallet finalizes a chunk input.
function finalizeChunk (index, input) {
  const { signature, pubkey } = input.partialSig[0]
  return { finalScriptSig: bitcoin.script.compile([signature, pubkey, input.redeemScript].map((b) => Buffer.from(b))) }
}

// Build and sign the commit, then build and sign the reveal that spends its legs.
async function signedPair (coin, key, { payload, feePerKb, pubkey = key.hex }) {
  const network = F.networkOf(coin.network)
  const prevTxs = new Map()
  const source = F.paymentFor('p2pkh', coin.network, key.publicKey)
  const utxos = [F.utxoFor(prevTxs, source.output, coin.funding, 'uncompressed-key')]
  const node = { estimate: coin.relay / 1e8, relayfee: coin.relay / 1e8, prevTxs }
  const common = { pubkey, data: 'BROADCAST|0|0|' + 'k'.repeat(payload), encoding: 'P2SH', change: source.address, feePerKb }

  const commit = await F.build(F.makeEncoder(coin.network, node), { ...common, utxos })
  const commitFee = F.feeOf(commit.psbt)
  commit.psbt.signAllInputs(key)
  commit.psbt.finalizeAllInputs()
  const commitTx = commit.psbt.extractTransaction(true)

  const encoder = F.makeEncoder(coin.network, node)
  const reveal = await F.build(encoder, { ...common, p2shHash: commitTx.getId(), p2shHex: commitTx.toHex() })
  const revealFee = F.feeOf(reveal.psbt)
  const chunks = reveal.psbt.data.inputs.map((input) => Buffer.from(input.redeemScript))
  reveal.psbt.signAllInputs(key)
  reveal.psbt.data.inputs.forEach((_, i) => reveal.psbt.finalizeInput(i, finalizeChunk))
  const revealTx = reveal.psbt.extractTransaction(true)
  return { network, source, encoder, commitTx, commitFee, revealTx, revealFee, chunks }
}

function changeBytes (pair) {
  return TxSizeEstimator.estimateOutputSizeForAddress(pair.source.address, pair.network)
}

for (const coin of COINS) {
  for (const [shape, payload] of Object.entries(PAYLOADS)) {
    describe(`${coin.network} P2SH reveal of ${shape}: sizes by public key form`, () => {
      for (const compressed of [false, true]) {
        const form = compressed ? 'compressed' : 'uncompressed'

        it(`estimates a reveal signed with a real ${form} key within the DER margin`, async () => {
          const key = keyFor(compressed)
          const pair = await signedPair(coin, key, { payload, feePerKb: coin.rate })
          const actual = pair.revealTx.byteLength()
          assert.strictEqual(pair.revealTx.outs.length, 2, 'the marker and the returned change')

          const whole = pair.encoder.estimateP2shRevealTx(pair.chunks, changeBytes(pair), key.publicKey.length)
          const slack = whole - actual
          const allowed = (DER_MARGIN + SIG_PUSH_JITTER) * pair.chunks.length
          assert.ok(slack >= 0 && slack <= allowed, `estimate ${whole} against a real ${actual} bytes`)

          pair.chunks.forEach((chunk, i) => {
            const script = pair.revealTx.ins[i].script.length
            const real = 40 + (script < 253 ? 1 : 3) + script
            const input = TxSizeEstimator.estimateP2shInputWithRedeem(chunk, key.publicKey.length)
            assert.ok(input >= real && input - real <= SIG_PUSH_JITTER, `input ${i}: estimate ${input} against a real ${real}`)
            assert.strictEqual(pair.encoder.estimateSpendingP2shTx(chunk, key.publicKey.length) - input, 10 + 19 + DER_MARGIN)
          })
        })

        for (const feePerKb of [coin.relay, coin.rate]) {
          it(`funds and keeps ${feePerKb} base units per kB on both transactions of ${form === 'compressed' ? 'a' : 'an'} ${form} key`, async () => {
            const pair = await signedPair(coin, keyFor(compressed), { payload, feePerKb })
            const owed = (tx) => Math.ceil(tx.byteLength() * feePerKb / 1000)
            assert.ok(Number(pair.commitFee) >= owed(pair.commitTx), `commit pays ${pair.commitFee} of ${owed(pair.commitTx)}`)
            assert.ok(Number(pair.revealFee) >= owed(pair.revealTx), `reveal pays ${pair.revealFee} of ${owed(pair.revealTx)}`)
          })
        }
      }
    })
  }
}

describe('P2SH reveal sizes for a compressed or unknown key', () => {
  it('keeps every estimate when no key length is given', () => {
    const encoder = F.makeEncoder('dogecoin-regtest')
    const chunk = Buffer.alloc(505)
    assert.strictEqual(TxSizeEstimator.estimateP2shInputWithRedeem(chunk), 658)
    assert.strictEqual(encoder.estimateSpendingP2shTx(chunk), 695)
    assert.strictEqual(encoder.estimateP2shRevealTx([chunk, chunk], 34), 1395)
  })

  for (const coin of COINS) {
    it(`${coin.network}: a compressed key and its address build the same transactions`, async () => {
      const key = keyFor(true)
      const byKey = await signedPair(coin, key, { payload: 3600, feePerKb: coin.rate })
      const byAddress = await signedPair(coin, key, { payload: 3600, feePerKb: coin.rate, pubkey: byKey.source.address })
      assert.strictEqual(byKey.commitTx.toHex(), byAddress.commitTx.toHex())
      assert.strictEqual(byKey.revealTx.toHex(), byAddress.revealTx.toHex())
      const size = byKey.encoder.estimateP2shRevealTx(byKey.chunks, 43)
      assert.strictEqual(Number(byKey.revealFee), Math.ceil(size * coin.rate / 1000), 'the fee is priced at the 33-byte size')
    })
  }
})
