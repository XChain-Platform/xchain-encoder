// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// The least rate the node takes now, its relay minimum or the minimum of a full
// mempool, on the three mainnets: no cap pulls a build under it, a build that cannot
// meet it is refused by name, and a node that inflates it is not believed.

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const { resolveFeeRates } = require('../../../src/XChainEncoder/build_transaction/fee_rates')
const { createJsonRpcController } = require('../../../src/api/json_rpc_methods')
const { PUBKEY_BUF, TXID_A, TXID_B, makeEncoder, makeLegacyUtxo, attachPrevTxs, getTestAddress } = require('../../integration/helpers/utxoFactory')

// Coin per kB. `low` is an estimate far under the minimum of a full mempool, `ceiling`
// the most this encoder believes from the node.
const CHAINS = {
  bitcoin: { relay: 0.000001, low: 0.000001, full: 0.0002, ceiling: 0.01 },
  litecoin: { relay: 0.00001, low: 0.00000998, full: 0.002, ceiling: 0.01 },
  dogecoin: { relay: 0.001, low: 0.001, full: 0.2, ceiling: 10 }
}
const perVbyte = coinPerKb => Math.round(coinPerKb * 1e5)
// One P2PKH input, the payment and the change, as the encoder sizes them.
const SIZE = 276

function setup (coin, { estimate = CHAINS[coin].low, minimum = CHAINS[coin].full } = {}) {
  const network = coin + '-mainnet'
  const encoder = makeEncoder(network)
  const address = getTestAddress(network)
  const utxo = makeLegacyUtxo(TXID_A, 0, 100000000000)
  utxo.scriptPubKey = bitcoin.address.toOutputScript(address, encoder.network).toString('hex')
  attachPrevTxs(encoder, [utxo], network)
  Object.assign(encoder.connector, {
    getNetworkInfo: async () => ({ relayfee: CHAINS[coin].relay }),
    getFeePerKilobyte: async () => {
      if (estimate === null) throw Object.assign(new Error('no estimate'), { noFeeEstimate: true })
      return estimate
    },
    getMempoolInfo: async () => ({ bytes: 300000000, mempoolminfee: minimum })
  })
  const pay = ({ fee = null, feePerKb = null } = {}) => encoder.createTransaction([utxo], address,
    [{ address, value: 10000000 }], '', null, fee, false, 'OP_RETURN', address, null, null, null, true, feePerKb)
  const quote = () => createJsonRpcController({ encoder, NETWORK: network }).estimate_fee()
  return { encoder, pay, quote }
}

async function ratesOf (encoder, feePerKb) {
  const build = { feePerKb, dust: null }
  const steps = resolveFeeRates.call(encoder, build)
  let step = steps.next()
  while (!step.done) step = steps.next(await step.value)
  return build
}

for (const coin of Object.keys(CHAINS)) {
  const { relay, low, full, ceiling } = CHAINS[coin]
  const least = SIZE * perVbyte(full)

  describe(`${coin}: the minimum of a full mempool`, function () {
    it('survives the caps when no rate is named, as quoted', async function () {
      const { pay, quote } = setup(coin)
      assert.ok(perVbyte(full) > perVbyte(low) * 100, 'the 100 times cap lies under the minimum')
      assert.deepStrictEqual(await quote(), { low: perVbyte(full), medium: perVbyte(full), high: perVbyte(full) })
      assert.strictEqual((await pay()).fee, least)
    })

    it('survives the caps when the caller names the quoted rate or the exact fee', async function () {
      const { pay, quote } = setup(coin)
      assert.strictEqual((await pay({ feePerKb: (await quote()).high * 1000 })).fee, least)
      assert.strictEqual((await setup(coin).pay({ fee: least })).fee, least)
    })

    it('refuses a named rate or fee under it', async function () {
      const { pay } = setup(coin)
      await assert.rejects(pay({ feePerKb: perVbyte(full) * 1000 - 1000 }), /feePerKb \d+ .*below the node relay minimum/)
      await assert.rejects(pay({ fee: least - 1 }), /fee \d+ is below the node relay minimum/)
    })

    it('lifts the caps only as far as itself', async function () {
      const { encoder, pay } = setup(coin)
      const build = await ratesOf(encoder, perVbyte(full) * 1000 * 50)
      assert.strictEqual(Math.round(build.feePerBytes * 1e8), perVbyte(full))
      await assert.rejects(pay({ fee: least * 2 }), /exceeds the maximum allowed/)
    })

    it('leaves the caps alone when the estimate is above it', async function () {
      const { encoder } = setup(coin, { estimate: full, minimum: relay })
      const build = await ratesOf(encoder, perVbyte(full) * 1000 * 5000)
      assert.strictEqual(Math.round(build.feePerBytes * 1e8), perVbyte(full) * 100)
      assert.strictEqual(build.nodeFeePerBytes, full / 1000)
    })

    it('carries the cap when the node has no estimate', async function () {
      const { pay } = setup(coin, { estimate: null })
      assert.strictEqual((await pay({ feePerKb: perVbyte(full) * 1000 })).fee, least)
    })

    it('refuses by name when MAX_FEE_RATE_KB lies under it', async function () {
      for (const feePerKb of [null, perVbyte(full) * 1000]) {
        const { encoder, pay } = setup(coin)
        encoder.maxFeePerBytes = full / 2000
        await assert.rejects(pay({ feePerKb }), err => err.operational === true &&
          err.xchainCode === 'NODE_MINIMUM_OVER_FEE_CAP' && /MAX_FEE_RATE_KB limit of \d+/.test(err.message))
      }
    })

    it('costs at most the sanity ceiling when the node inflates it', async function () {
      const top = setup(coin, { minimum: ceiling })
      assert.strictEqual((await top.pay()).fee, SIZE * perVbyte(ceiling))
      const over = setup(coin, { minimum: ceiling * 1.01 })
      for (const call of [over.pay(), over.pay({ feePerKb: perVbyte(full) * 1000 }), over.pay({ fee: least })]) {
        await assert.rejects(call, err => err.xchainCode === 'NODE_MINIMUM_FEE_UNUSABLE')
      }
      await assert.rejects(over.quote(), err => err.code === -32010 && err.data.reason === 'NODE_MINIMUM_FEE_UNUSABLE')
    })

    it('falls back to the relay minimum when the mempool cannot be read', async function () {
      const { encoder } = setup(coin)
      encoder.connector.getMempoolInfo = async () => { throw new Error('no answer') }
      assert.strictEqual(Math.round((await ratesOf(encoder, null)).feePerBytes * 1e8), Math.max(1, perVbyte(Math.max(relay, low))))
    })
  })
}

describe('envelope cancel under a full mempool', function () {
  for (const coin of ['bitcoin', 'litecoin']) {
    const rate = perVbyte(CHAINS[coin].full)
    const cancel = ({ encoder }, extra) => encoder.createEnvelopeCancelTransaction({
      commitTxid: TXID_B, commitVout: 0, commitValue: 10000000, internalPubkey: PUBKEY_BUF.toString('hex'),
      tapleafHash: 'c'.repeat(64), destination: getTestAddress(coin + '-mainnet'), ...extra
    })

    it(coin + ': pays the minimum through the caps, named or not', async function () {
      const unnamed = (await cancel(setup(coin))).fee
      assert.ok(unnamed >= 100 * rate && unnamed <= 120 * rate, String(unnamed))
      assert.strictEqual((await cancel(setup(coin), { feePerKb: rate * 1000 })).fee, unnamed)
    })

    it(coin + ': refuses a rate under it, a cap under it and an inflated one', async function () {
      await assert.rejects(cancel(setup(coin), { feePerKb: rate * 500 }), /below the node relay minimum/)
      const capped = setup(coin)
      capped.encoder.maxFeePerBytes = CHAINS[coin].full / 2000
      await assert.rejects(cancel(capped), err => err.xchainCode === 'NODE_MINIMUM_OVER_FEE_CAP')
      await assert.rejects(cancel(setup(coin, { minimum: 1 })), err => err.xchainCode === 'NODE_MINIMUM_FEE_UNUSABLE')
    })
  }
})
