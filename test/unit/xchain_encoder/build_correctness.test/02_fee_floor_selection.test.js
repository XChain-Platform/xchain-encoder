// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// The fee is floored at what a node relays the transaction for, and input selection has to
// aim at that floored fee. Selecting against the unfloored fee stopped one input short and a
// fundable spend failed with insufficient funds. Only a bare multisig output, counted at
// 400 bytes of signature operations, puts that floor above the fee a rate asks for.

'use strict'

const assert = require('assert')
const F = require('./helpers/build_fixture')

function twoInputSpend (coin, kind, a, b, pay, extra) {
  return F.create(F.makeEncoder(coin, extra.encoderOver), {
    utxos: [F.makeUtxo(coin, kind, a), F.makeUtxo(coin, kind, b)], pubkey: F.p2pkhAddr(coin),
    compressedPubKey: F.PUB_HEX, data: 'BROADCAST|0|0|x', encoding: extra.encoding || 'OP_RETURN', change: F.p2pkhAddr(coin),
    customOutputs: [{ address: F.otherAddr(coin), value: pay }], fee: extra.fee, feePerKb: extra.feePerKb
  })
}

describe('input selection targets the floored fee', () => {
  const cases = [
    { label: 'btc caller rate 1 sat/vB', coin: 'btc', kind: 'p2wpkh', a: 10000, b: 5000, pay: 9900, relay: 250, feePerKb: 1000 },
    { label: 'btc MULTISIGN at 1 sat/vB', coin: 'btc', kind: 'p2wpkh', a: 10000, b: 5000, pay: 8900, relay: 420, feePerKb: 1000, encoding: 'MULTISIGN' },
    { label: 'btc MULTISIGN explicit fee under the relay minimum', coin: 'btc', kind: 'p2wpkh', a: 10000, b: 5000, pay: 8800, relay: 420, fee: 360, encoding: 'MULTISIGN' },
    { label: 'ltc caller rate 1 lit/vB', coin: 'ltc', kind: 'p2wpkh', a: 100000, b: 50000, pay: 99900, relay: 250, feePerKb: 1000 },
    { label: 'ltc node estimate of 2 lit/vB', coin: 'ltc', kind: 'p2wpkh', a: 100000, b: 50000, pay: 99700, relay: 250, encoderOver: { est: 0.00002 } },
    { label: 'ltc MULTISIGN at 1 lit/vB', coin: 'ltc', kind: 'p2wpkh', a: 100000, b: 50000, pay: 91800, relay: 420, feePerKb: 1000, encoding: 'MULTISIGN' },
    { label: 'doge caller rate at the relay floor', coin: 'doge', kind: 'p2pkh', a: 5000000, b: 3000000, pay: 4980000, relay: 40000, feePerKb: 100000 },
    { label: 'doge MULTISIGN at the relay floor', coin: 'doge', kind: 'p2pkh', a: 5000000, b: 3000000, pay: 3960000, relay: 42000, feePerKb: 100000, encoding: 'MULTISIGN' }
  ]
  for (const c of cases) {
    it(`${c.label}: a spend the two inputs fund builds with both`, async () => {
      const res = await twoInputSpend(c.coin, c.kind, c.a, c.b, c.pay, c)
      const a = F.account(res.psbt)
      assert.strictEqual(res.psbt.inputCount, 2)
      assert.strictEqual(a.ins, a.outs + a.fee, 'value is conserved')
      assert.ok(Number(a.fee) >= c.relay, `fee ${a.fee} is at least the relay minimum ${c.relay}`)
    })
  }

  it('an explicit fee raised to the relay minimum is reported with both amounts', async () => {
    const res = await twoInputSpend('btc', 'p2wpkh', 10000, 5000, 7000, { fee: 300, encoding: 'MULTISIGN' })
    const a = F.account(res.psbt)
    assert.strictEqual(res.fee, Number(a.fee))
    assert.strictEqual(res.requestedFee, 300)
    const warning = (res.warnings || []).find(item => item.code === 'FEE_RAISED_TO_RELAY_MINIMUM')
    assert.ok(warning, 'the caller is told the explicit fee was raised')
    assert.match(warning.message, new RegExp(`from 300 to ${a.fee} base units`))
  })

  it('a node-rate fee raised to the floor does not claim the caller requested it', async () => {
    const res = await twoInputSpend('btc', 'p2wpkh', 10000, 5000, 7000, {
      encoderOver: { est: 0.00001 }, encoding: 'MULTISIGN'
    })
    assert.ok(res.fee >= 400)
    assert.strictEqual(res.fee, Number(F.account(res.psbt).fee))
    assert.strictEqual(res.requestedFee, undefined)
    assert.ok(!res.warnings || !res.warnings.some(item => item.code === 'FEE_RAISED_TO_RELAY_MINIMUM'))
  })

  it('an unfundable spend names the fee the build needs and the fee that was requested', async () => {
    let caught = null
    try {
      await F.create(F.makeEncoder('btc'), {
        utxos: [F.makeUtxo('btc', 'p2wpkh', 10000)], pubkey: F.p2pkhAddr('btc'), compressedPubKey: F.PUB_HEX, data: 'BROADCAST|0|0|x',
        encoding: 'MULTISIGN', change: F.p2pkhAddr('btc'), customOutputs: [{ address: F.otherAddr('btc'), value: 8880 }], fee: 300
      })
    } catch (err) { caught = err }
    assert.ok(caught, 'the build is refused')
    assert.strictEqual(caught.xchainCode, 'INSUFFICIENT_FUNDS')
    assert.strictEqual(caught.details.fee, 445)
    assert.strictEqual(caught.details.requestedFee, 300)
    assert.match(caught.message, /fee 445/)
    assert.match(caught.message, /requested fee 300/)
  })
})
