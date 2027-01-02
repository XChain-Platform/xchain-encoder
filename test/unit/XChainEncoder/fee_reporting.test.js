// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const assert = require('assert')
const { attachFeeReport } = require('../../../src/XChainEncoder/build_transaction/fee_reporting.js')

function resultWithOutputs(...values){
  return { psbt: { txOutputs: values.map(value => ({ value })) } }
}

describe('create_tx fee reporting', function () {
  it('measures a single transaction from selected inputs minus outputs', function () {
    const result = resultWithOutputs(700, 100)
    attachFeeReport({ inputSatoshis: 1000n, requestedFee: 200 }, result)
    assert.strictEqual(result.fee, 200)
    assert.strictEqual(result.requestedFee, 200)
  })

  it('uses reveal-leg funding for P2SH and P2WSH results', function () {
    const result = resultWithOutputs(700)
    attachFeeReport({ p2shHash: 'funding', phaseLegInputSatoshis: 900n }, result)
    assert.strictEqual(result.fee, 200)
  })

  it('uses the signed commit output for a two-step TAPROOT reveal', function () {
    const result = resultWithOutputs(500)
    attachFeeReport({
      p2shHash: 'commit', twoStepSignedCommit: {},
      twoStepEnvelopeContext: { commitValue: 600 }
    }, result)
    assert.strictEqual(result.fee, 100)
  })

  it('names the requested fee, uplift and ancestor package in the ancestor warning', function () {
    const result = resultWithOutputs(700)
    attachFeeReport({
      inputSatoshis: 1000n, requestedFee: 1234567,
      ancestorUplift: { wanted: 90, applied: 80, ancestorSize: 4321, ancestorFeeSat: 55, unconfirmedInputs: 2 }
    }, result)
    const warning = result.warnings.find(item => item.code === 'FEE_RAISED_FOR_ANCESTORS')
    assert.match(warning.message, /from the requested fee 1234567 by 80 of 90 wanted base units/)
    assert.match(warning.message, /2 unconfirmed input\(s\) with a 4321-byte ancestor package paying 55 base units/)
    assert.match(warning.message, /the uplift was clamped/)
  })

  it('omits the requested fee from the ancestor warning when none was supplied', function () {
    const result = resultWithOutputs(700)
    attachFeeReport({
      inputSatoshis: 1000n, requestedFee: null,
      ancestorUplift: { wanted: 90, applied: 90, ancestorSize: 4321, ancestorFeeSat: 55, unconfirmedInputs: 1 }
    }, result)
    const warning = result.warnings.find(item => item.code === 'FEE_RAISED_FOR_ANCESTORS')
    assert.match(warning.message, /^Fee raised by 90 of 90 wanted base units/)
    assert.ok(!/clamped/.test(warning.message))
  })
})

describe('create_tx fee reporting', function () {
  it('names both amounts in the relay minimum warning and both prefund amounts', function () {
    const result = resultWithOutputs(700)
    attachFeeReport({
      inputSatoshis: 1000n, requestedFee: 100,
      relayFloorRaise: { from: 100, to: 300 },
      revealPrefundRaise: { wanted: 500, applied: 400 }
    }, result)
    const relay = result.warnings.find(item => item.code === 'FEE_RAISED_TO_RELAY_MINIMUM')
    const prefund = result.warnings.find(item => item.code === 'REVEAL_PREFUND_RAISED')
    assert.match(relay.message, /^Fee raised from 100 to 300 base units, the least a node relays/)
    assert.match(prefund.message, /^Reveal prefund raised by 400 of 500 wanted base units/)
    assert.match(prefund.message, /the prefund was clamped/)
  })

  it('refuses an impossible negative miner fee', function () {
    assert.throws(
      () => attachFeeReport({ inputSatoshis: 100n }, resultWithOutputs(101)),
      /outputs exceed its known inputs/
    )
  })
})
