// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// estimate_fee on the three mainnets: slow and normal near what confirms while
// blocks have room, following the node when they are full, never under what it relays, and
// still usable when the node answers without an estimate. The quiet Dogecoin and
// the Bitcoin and Litecoin answers are recorded from live nodes.

const assert = require('assert')
const { createJsonRpcController } = require('../../../../src/api/json_rpc_methods')
const { OperationalError } = require('../../../../src/build/errors')

const RELAY = { bitcoin: 0.000001, litecoin: 0.00001, dogecoin: 0.001 }
const COINS = Object.keys(RELAY)
const ROOM = 18146
const DOGE_STEADY = { 1: 0.5072055, 3: 0.5072055, 6: 0.01002762, 12: 0.01002762 }
// Ten minutes later the 6-block answer had jumped as well.
const DOGE_JUMPED = { 1: 0.50704842, 3: 0.50704842, 6: 0.29536775, 12: 0.0100267 }

function controllerFor ({ coin, rates, mempool, calls = [] }) {
  const connector = {
    assertNodeTier: async () => {},
    getNetworkInfo: async () => ({ relayfee: RELAY[coin] }),
    getFeePerKilobyte: async target => {
      calls.push(target)
      const rate = rates[target]
      if (rate instanceof Error) throw rate
      if (rate === undefined) throw Object.assign(new Error('Error getting smart fee from node'), { noFeeEstimate: true })
      return rate
    },
    getMempoolInfo: async () => {
      if (mempool instanceof Error) throw mempool
      return mempool
    }
  }
  return createJsonRpcController({ encoder: { connector }, NETWORK: coin + '-mainnet' })
}

const quote = opts => controllerFor(opts).estimate_fee()

describe('estimate_fee on a quiet Dogecoin mainnet', function () {
  it('keeps slow and normal near what confirms and leaves fast at the node answer', async function () {
    assert.deepStrictEqual(await quote({ coin: 'dogecoin', rates: DOGE_STEADY, mempool: { bytes: ROOM, mempoolminfee: 0 } }),
      { low: 1003, medium: 2006, high: 50721 })
  })

  it('keeps the slow speed low when the 6-block answer jumps too', async function () {
    assert.deepStrictEqual(await quote({ coin: 'dogecoin', rates: DOGE_JUMPED, mempool: { bytes: ROOM, mempoolminfee: 0 } }),
      { low: 1003, medium: 2005, high: 50705 })
  })

  it('leaves a node answer under the ceiling alone', async function () {
    const rates = { 1: 0.015, 3: 0.012, 6: 0.01, 12: 0.01 }
    assert.deepStrictEqual(await quote({ coin: 'dogecoin', rates, mempool: { bytes: ROOM, mempoolminfee: 0 } }),
      { low: 1000, medium: 1200, high: 1500 })
  })

  it('never ties a ceiling to a base under the recommended rate', async function () {
    const rates = Object.assign({}, DOGE_STEADY, { 12: 0.001 })
    assert.deepStrictEqual(await quote({ coin: 'dogecoin', rates, mempool: { bytes: ROOM, mempoolminfee: 0 } }),
      { low: 1000, medium: 2000, high: 50721 })
  })

  it('keeps the order when the answers contradict it', async function () {
    const odd = { 1: 0.005, 3: 0.3, 6: 0.5, 12: 0.015 }
    assert.deepStrictEqual(await quote({ coin: 'dogecoin', rates: odd, mempool: { bytes: ROOM, mempoolminfee: 0 } }),
      { low: 1500, medium: 3000, high: 3000 })
    for (const missing of [1, 3, 6, 12]) {
      const { low, medium, high } = await quote({ coin: 'dogecoin', rates: Object.assign({}, DOGE_STEADY, { [missing]: undefined }), mempool: { bytes: ROOM } })
      assert.ok(low <= medium && medium <= high, missing + ': ' + [low, medium, high])
    }
  })

  it('rises with the node once cheap payments stop confirming', async function () {
    const rates = { 1: 0.6, 3: 0.55, 6: 0.52, 12: 0.5 }
    assert.deepStrictEqual(await quote({ coin: 'dogecoin', rates, mempool: { bytes: ROOM, mempoolminfee: 0 } }),
      { low: 50000, medium: 55000, high: 60000 })
  })

  for (const [name, mempool] of [
    ['more waits than one block holds', { bytes: 750001, mempoolminfee: 0 }],
    ['the mempool cannot be read', new Error('method not found')],
    ['the mempool size is missing', {}]
  ]) {
    it('uses the node answer when ' + name, async function () {
      assert.deepStrictEqual(await quote({ coin: 'dogecoin', rates: DOGE_STEADY, mempool }),
        { low: 1003, medium: 50721, high: 50721 })
    })
  }

  it('uses the node answer when the 12-block rate is missing', async function () {
    const rates = Object.assign({}, DOGE_STEADY, { 12: undefined })
    assert.deepStrictEqual(await quote({ coin: 'dogecoin', rates, mempool: { bytes: ROOM } }),
      { low: 1003, medium: 50721, high: 50721 })
  })
})

describe('estimate_fee with the operator ceiling on Dogecoin mainnet', function () {
  afterEach(function () { delete process.env.SUGGESTED_FEE_MAX_PER_VBYTE })

  it('0 restores the node answer', async function () {
    process.env.SUGGESTED_FEE_MAX_PER_VBYTE = '0'
    assert.deepStrictEqual(await quote({ coin: 'dogecoin', rates: DOGE_STEADY, mempool: { bytes: ROOM } }),
      { low: 1003, medium: 50721, high: 50721 })
  })

  it('a number replaces the rule', async function () {
    process.env.SUGGESTED_FEE_MAX_PER_VBYTE = '3000'
    assert.deepStrictEqual(await quote({ coin: 'dogecoin', rates: DOGE_STEADY, mempool: { bytes: ROOM } }),
      { low: 1003, medium: 3000, high: 3000 })
  })
})

describe('estimate_fee on Bitcoin and Litecoin mainnets while 1 per vByte confirms', function () {
  it('answers 1 for every speed on the recorded answers, asking no extra estimate', async function () {
    const calls = []
    assert.deepStrictEqual(await quote({ coin: 'bitcoin', rates: { 1: 0.00000234, 3: 0.00000234, 6: 0.00000202 }, mempool: { bytes: 41191374, mempoolminfee: 0.000001 }, calls }),
      { low: 1, medium: 1, high: 1 })
    assert.deepStrictEqual(await quote({ coin: 'litecoin', rates: { 1: 0.00000998, 3: 0.00000998, 6: 0.00000998 }, mempool: { bytes: 108983, mempoolminfee: 0.00001 }, calls }),
      { low: 1, medium: 1, high: 1 })
    assert.deepStrictEqual(calls, [6, 3, 1, 6, 3, 1])
  })
})

describe('estimate_fee on a busy mainnet', function () {
  const BUSY = {
    bitcoin: { rates: { 1: 0.00085, 3: 0.0006, 6: 0.00035 }, want: { low: 35, medium: 60, high: 85 } },
    litecoin: { rates: { 1: 0.0004, 3: 0.00022, 6: 0.00012 }, want: { low: 12, medium: 22, high: 40 } },
    dogecoin: { rates: { 1: 1.2, 3: 0.7, 6: 0.09, 12: 0.03 }, want: { low: 9000, medium: 70000, high: 120000 } }
  }
  for (const coin of COINS) {
    it(coin + ': the speeds rise and separate', async function () {
      assert.deepStrictEqual(await quote({ coin, rates: BUSY[coin].rates, mempool: { bytes: 20000000, mempoolminfee: RELAY[coin] } }), BUSY[coin].want)
    })

    it(coin + ': no speed falls under the minimum of a full mempool', async function () {
      const low = RELAY[coin] / 2
      const minimum = RELAY[coin] * 42.1
      const out = await quote({ coin, rates: { 1: low, 3: low, 6: low, 12: low }, mempool: { bytes: 300000000, mempoolminfee: minimum } })
      const floor = Math.ceil(Math.round(minimum * 1e8) / 1000)
      assert.deepStrictEqual(out, { low: floor, medium: floor, high: floor })
    })
  }
})

describe('estimate_fee when a mainnet node has no estimate', function () {
  const DEFAULTS = {
    bitcoin: { low: 1, medium: 6, high: 10 },
    litecoin: { low: 1, medium: 1, high: 2 },
    dogecoin: { low: 1000, medium: 2000, high: 5000 }
  }
  for (const coin of COINS) {
    it(coin + ': suggests the default rates', async function () {
      assert.deepStrictEqual(await quote({ coin, rates: {}, mempool: { bytes: ROOM, mempoolminfee: 0 } }), DEFAULTS[coin])
    })

    it(coin + ': keeps an unreachable node a retryable error', async function () {
      const down = new OperationalError('NODE_UNREACHABLE', 'down')
      await assert.rejects(quote({ coin, rates: { 6: down }, mempool: down }), err => err.code === -32010)
    })
  }

  it('fills only the speed the node left out and keeps the order', async function () {
    const rates = { 3: 0.00009, 6: 0.00004 }
    assert.deepStrictEqual(await quote({ coin: 'bitcoin', rates, mempool: { bytes: ROOM } }), { low: 4, medium: 9, high: 10 })
  })

  it('never quotes a default a build would clamp', async function () {
    for (const coin of COINS) {
      const { high } = await quote({ coin, rates: {}, mempool: { bytes: ROOM, mempoolminfee: 0 } })
      assert.ok(high <= Math.round(RELAY[coin] * 1e5 * 100), coin)
    }
  })

  for (const target of [6, 3, 1]) {
    it(`refuses the quote when the ${target}-block call fails for any other reason`, async function () {
      const rates = { 1: 0.00085, 3: 0.00085, 6: 0.00085, [target]: new Error('Request failed with status code 503') }
      await assert.rejects(quote({ coin: 'bitcoin', rates, mempool: { bytes: ROOM } }), err => err.code === -32603)
    })
  }
})
