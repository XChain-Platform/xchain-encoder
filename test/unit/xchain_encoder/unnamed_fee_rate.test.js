// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// A build or envelope cancel that names no rate pays at least the fast rate estimate_fee
// quotes from the same node answers, and at least what the node takes now. A named rate,
// the quotes and the anchor of the fee caps stay as they are.

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const { createJsonRpcController } = require('../../../src/api/json_rpc_methods')
const { resolveFeeRates } = require('../../../src/XChainEncoder/build_transaction/fee_rates')
const { PUBKEY_BUF, TXID_A, makeEncoder, attachPrevTxs, getTestAddress } = require('../../integration/helpers/utxoFactory')

// Answers in coin per kB for targets 1, 3, 6 and 12, the mempool minimum and its bytes.
const node = (rates, min, bytes) => ({ 1: rates[0], 3: rates[1], 6: rates[2], 12: rates[3], min, bytes })
const LIVE = {
  'bitcoin-mainnet': { relay: 0.000001, answers: node([0.00000247, 0.00000234, 0.00000202, 0.00000202], 0.000001, 41834150) },
  'litecoin-mainnet': { relay: 0.00001, answers: node([0.00000998, 0.00000998, 0.00000998, 0.00000998], 0.00001, 96141) },
  'dogecoin-mainnet': { relay: 0.001, answers: node([0.41379951, 0.30978793, 0.01002565, 0.01002565], 0, 18146) }
}
const NETWORKS = Object.keys(LIVE)

function setup (network, answers = LIVE[network].answers) {
  const encoder = makeEncoder(network)
  Object.assign(encoder.connector, {
    assertNodeTier: async () => {},
    getNetworkInfo: async () => ({ relayfee: LIVE[network].relay }),
    getFeePerKilobyte: async target => answers[target],
    getBlockCount: async () => 10000000,
    getMempoolInfo: async () => ({ bytes: answers.bytes, mempoolminfee: answers.min })
  })
  return encoder
}

const quoteOf = (encoder, network) => createJsonRpcController({ encoder, NETWORK: network }).estimate_fee()

// Drives the rate step of a build and returns its rates in base units per vByte.
async function ratesOf (encoder, feePerKb = null) {
  const build = { feePerKb, dust: null }
  const steps = resolveFeeRates.call(encoder, build)
  let step = steps.next()
  while (!step.done) step = steps.next(await step.value)
  const perVbyte = rate => Number((rate * 1e8).toFixed(6))
  return { charged: perVbyte(build.feePerBytes), anchor: perVbyte(build.nodeFeePerBytes) }
}

// One build through the public entry point, from a fresh coin; `reveal` names a commit.
async function feeOf (network, { data, encoding = null, feePerKb = null, reveal = null }) {
  const encoder = setup(network)
  const segwit = encoder.network.supportsSegwit !== false
  const script = bitcoin.payments[segwit ? 'p2wpkh' : 'p2pkh']({ pubkey: PUBKEY_BUF, network: encoder.network }).output
  const utxo = { txid: TXID_A, vout: 0, value: '100000000000', confirmations: 6, scriptPubKey: script.toString('hex') }
  attachPrevTxs(encoder, [utxo], network)
  const result = await encoder.createTransaction([utxo], PUBKEY_BUF.toString('hex'), null, data, null, null, false, encoding,
    getTestAddress(network), reveal && reveal.getId(), reveal && reveal.toHex(), null, true, feePerKb)
  return { fee: Number(result.fee), result }
}

function signedCommit (psbt, segwit) {
  const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
  const unlocking = [Buffer.concat([Buffer.from('3045022100', 'hex'), Buffer.alloc(32, 1), Buffer.from('0220', 'hex'), Buffer.alloc(32, 1), Buffer.from([1])]), PUBKEY_BUF]
  if (segwit) tx.setWitness(0, unlocking)
  else tx.setInputScript(0, bitcoin.script.compile(unlocking))
  return tx
}

describe('a build that names no fee rate', function () {
  for (const network of NETWORKS) {
    it(`pays the fast suggestion on ${network}`, async function () {
      const encoder = setup(network)
      const { high } = await quoteOf(encoder, network)
      const { charged } = await ratesOf(encoder)
      assert.ok(charged >= high, `${charged} is under the suggested ${high}`)
      assert.ok(charged - high < 1, `${charged} is a whole unit over the suggested ${high}`)
    })

    it(`pays for a token send what the fast rate named outright pays on ${network}`, async function () {
      const { high } = await quoteOf(setup(network), network)
      const data = 'SEND|0|TEST|1|nobody'
      const named = await feeOf(network, { data, feePerKb: high * 1000 })
      assert.strictEqual((await feeOf(network, { data })).fee, named.fee)
    })

    it(`pays at both steps of a P2SH pair what the fast rate pays on ${network}`, async function () {
      const { high } = await quoteOf(setup(network), network)
      const data = 'BROADCAST|0|0|' + 'x'.repeat(1000)
      const segwit = network !== 'dogecoin-mainnet'
      const pair = async feePerKb => {
        const commit = await feeOf(network, { data, encoding: 'P2SH', feePerKb })
        const reveal = await feeOf(network, { data, encoding: 'P2SH', feePerKb, reveal: signedCommit(commit.result.psbt, segwit) })
        return [commit.fee, reveal.fee, (reveal.result.warnings || []).map(w => w.code)]
      }
      assert.deepStrictEqual(await pair(null), await pair(high * 1000))
    })
  }

  it('never pays under the fast suggestion or the node minimum over ordered answers', async function () {
    const V = [0.000001, 0.00000149, 0.0000015, 0.00000998, 0.0000251, 0.0004]
    const low = []
    let n = 0
    for (const a of V) for (const b of V) for (const c of V) for (const min of [0, 0.000001, 0.0000111, 0.0002]) {
      if (!(a >= b && b >= c)) continue
      const encoder = setup('bitcoin-mainnet', node([a, b, c, c], min, 300000000))
      const { high } = await quoteOf(encoder, 'bitcoin-mainnet')
      const { charged } = await ratesOf(encoder)
      n++
      if (charged < high || charged < min * 1e5) low.push([a, b, c, min, charged, high])
    }
    assert.strictEqual(n, 224)
    assert.deepStrictEqual(low, [])
  })

  it('keeps an estimate that is above its rounded suggestion', async function () {
    const encoder = setup('bitcoin-mainnet', node([0.0000244, 0.0000244, 0.0000244, 0.0000244], 0.000001, 41834150))
    assert.strictEqual((await quoteOf(encoder, 'bitcoin-mainnet')).high, 2)
    assert.strictEqual((await ratesOf(encoder)).charged, 2.44)
  })

  it('leaves the anchor of the fee caps at the node estimate', async function () {
    assert.strictEqual((await ratesOf(setup('bitcoin-mainnet'))).anchor, 0.247)
  })

  it('still yields to the operator limit', async function () {
    const encoder = setup('bitcoin-mainnet')
    encoder.maxFeePerBytes = 0.5 / 1e8
    assert.strictEqual((await ratesOf(encoder)).charged, 0.5)
  })
})

describe('a build that names a fee rate', function () {
  for (const perKb of [100, 250, 1000, 7000]) {
    it(`charges ${perKb} per kB as named on bitcoin-mainnet`, async function () {
      assert.strictEqual((await ratesOf(setup('bitcoin-mainnet'), perKb)).charged, perKb / 1000)
    })
  }
})

describe('an envelope cancel that names no fee rate', function () {
  const cancel = (network, feePerKb = null) => {
    const encoder = setup(network)
    return encoder.createEnvelopeCancelTransaction({ commitTxid: 'b'.repeat(64), commitVout: 0, commitValue: 1000000,
      internalPubkey: PUBKEY_BUF.toString('hex'), tapleafHash: 'c'.repeat(64), destination: getTestAddress(network), feePerKb })
  }

  for (const network of ['bitcoin-mainnet', 'litecoin-mainnet']) {
    it(`pays the fast suggestion on ${network}`, async function () {
      const { high } = await quoteOf(setup(network), network)
      assert.strictEqual((await cancel(network)).fee, (await cancel(network, high * 1000)).fee)
    })
  }

  it('leaves a named rate under 1 per vB as named', async function () {
    assert.ok((await cancel('bitcoin-mainnet', 250)).fee < (await cancel('bitcoin-mainnet')).fee)
  })
})
