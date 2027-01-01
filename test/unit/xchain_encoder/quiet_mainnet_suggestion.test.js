// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// A Dogecoin mainnet build that names no rate pays the fast suggestion, and one
// that names a rate pays exactly that, far over the suggestion included.

const assert = require('assert')
const { resolveFeeRates } = require('../../../src/XChainEncoder/build_transaction/fee_rates')
const { readSuggestionContext } = require('../../../src/XChainEncoder/suggested_fee')

const STEADY = { 1: 0.5072055, 12: 0.01002762 }

function encoderFor (bytes, calls = []) {
  return {
    networkKey: 'dogecoin-mainnet',
    maxFeePerBytes: null,
    maxFeeRateMultiplier: 100,
    outputFloor: 1000000,
    connector: {
      getNetworkInfo: async () => ({ relayfee: 0.001 }),
      getFeePerKilobyte: async target => { calls.push(target); return STEADY[target] },
      getMempoolInfo: async () => { calls.push('mempool'); return { bytes, mempoolminfee: 0 } }
    }
  }
}

// Drives the rate generator the way the build does, one wait at a time.
async function ratesOf (encoder, feePerKb) {
  const build = { feePerKb, dust: null }
  const steps = resolveFeeRates.call(encoder, build)
  let step = steps.next()
  while (!step.done) step = steps.next(await step.value)
  return { charged: Math.round(build.feePerBytes * 1e8), anchor: Math.round(build.nodeFeePerBytes * 1e8) }
}

describe('Dogecoin mainnet build rate', function () {
  it('charges the node rate, the fast suggestion, when none is named', async function () {
    const calls = []
    assert.deepStrictEqual(await ratesOf(encoderFor(18146, calls), null), { charged: 50721, anchor: 50721 })
    assert.deepStrictEqual(calls, [1, 'mempool'], 'the fast rate needs no 12-block answer')
  })

  it('charges the node rate when more waits than one block holds', async function () {
    assert.deepStrictEqual(await ratesOf(encoderFor(5000000), null), { charged: 50721, anchor: 50721 })
  })

  for (const rate of [150, 1000, 50721, 4000000]) {
    it(`never changes a named rate of ${rate}`, async function () {
      const calls = []
      assert.deepStrictEqual(await ratesOf(encoderFor(18146, calls), rate * 1000), { charged: rate, anchor: 50721 })
      assert.deepStrictEqual(calls, [1, 'mempool'], 'a named rate asks only for the minimum')
    })
  }
})

describe('readSuggestionContext', function () {
  it('reads nothing on a test chain', async function () {
    const calls = []
    assert.strictEqual(await readSuggestionContext(encoderFor(1, calls).connector, 'dogecoin-testnet'), null)
    assert.deepStrictEqual(calls, [])
  })

  it('asks for the 12-block rate at exactly one waiting block and not past it', async function () {
    const at = []
    const past = []
    await readSuggestionContext(encoderFor(750000, at).connector, 'dogecoin-mainnet')
    await readSuggestionContext(encoderFor(750001, past).connector, 'dogecoin-mainnet')
    assert.deepStrictEqual([at, past], [['mempool', 12], ['mempool']])
  })
})
