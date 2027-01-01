// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// The chosen fee rate is what a transaction pays: the only floor under it is the least fee a
// node relays, its relayfee times the size it counts. Every transaction of a two-step action
// has to clear that floor alone, and none of them may be lifted to the coin's dust threshold,
// which is a rule about output values.

'use strict'

const assert = require('assert')
const F = require('./helpers/build_fixture')

const COINS = {
  btc: { kind: 'p2wpkh', perByte: 1, rates: [1, 2, 5], value: 100000000 },
  ltc: { kind: 'p2wpkh', perByte: 1, rates: [1, 2, 5], value: 1000000000 },
  doge: { kind: 'p2pkh', perByte: 100, rates: [100, 200, 500], value: 100000000000 }
}
const LONG = 'BROADCAST|0|0|' + 'x'.repeat(190)
const LONGER = 'BROADCAST|0|0|' + 'x'.repeat(1190)
const pay = (coin) => [{ address: F.otherAddr(coin), value: 2000000 }]
const ACTIONS = [
  { name: 'a coin payment', outs: pay },
  { name: 'an OP_RETURN action', data: 'BROADCAST|0|0|x' },
  { name: 'an OP_RETURN action with a fee output', data: 'BROADCAST|0|0|x', outs: pay },
  { name: 'a P2SH pair', data: LONG, encoding: 'P2SH' },
  { name: 'a P2SH pair with a fee output', data: LONG, encoding: 'P2SH', outs: pay },
  { name: 'a multi-leg P2SH pair', data: LONGER, encoding: 'P2SH' },
  { name: 'a multi-leg P2SH pair with a fee output', data: LONGER, encoding: 'P2SH', outs: pay },
  { name: 'a P2WSH pair', data: LONG, encoding: 'P2WSH' },
  { name: 'a P2WSH pair with a fee output', data: LONG, encoding: 'P2WSH', outs: pay },
  { name: 'a multi-leg P2WSH pair', data: LONGER, encoding: 'P2WSH' },
  { name: 'an envelope pair', data: LONG, encoding: 'TAPROOT' },
  { name: 'a two-step envelope', data: LONG, encoding: 'TAPROOT', twoStep: true }
]
const SEGWIT_ONLY = ['P2WSH', 'TAPROOT']

// The size a node charges for: the virtual size, or 20 bytes per legacy signature operation
// (a bare multisig output counts 20 of them) and 5 per witness one, whichever is larger.
function countedSize (psbt) {
  const sigops = psbt.txOutputs.reduce((sum, { script }) =>
    sum + (script[script.length - 1] === 0xae ? 400 : script[0] === 0x76 ? 20 : 0), 0)
  return Math.max(F.account(psbt).vsize, sigops + 5 * psbt.data.inputs.filter(i => i.witnessUtxo).length)
}

function request (coin, action, extra) {
  return {
    utxos: [F.makeUtxo(coin, COINS[coin].kind, COINS[coin].value)], pubkey: F.p2pkhAddr(coin), compressedPubKey: F.PUB_HEX,
    data: action.data, encoding: action.encoding, change: F.p2pkhAddr(coin),
    customOutputs: action.outs && action.outs(coin), ...extra
  }
}

// Every transaction an action puts on the chain, in order.
async function transactions (encoder, coin, action, feePerKb) {
  const ask = (extra) => F.create(encoder, request(coin, action, { feePerKb, ...extra }))
  const first = await ask({ options: action.twoStep ? { twoStepEnvelope: true } : null })
  const list = [first.psbt]
  const { tx } = F.account(first.psbt)
  if (first.revealPsbt) list.push(first.revealPsbt)
  if (action.twoStep) list.push((await ask({ utxos: [], options: { envelopeCommitHex: tx.toHex() } })).psbt)
  if (action.encoding === 'P2SH' || action.encoding === 'P2WSH') {
    list.push((await ask({ utxos: [], p2shHash: tx.getId(), p2shHex: tx.toHex() })).psbt)
  }
  return list
}

function assertPaysRate (psbt, rate, perByte, label) {
  const size = countedSize(psbt)
  const fee = Number(F.account(psbt).fee)
  assert.ok(fee >= size * perByte, `${label}: fee ${fee} relays ${size} bytes`)
  assert.ok(fee >= size * rate, `${label}: fee ${fee} meets ${rate} per byte on ${size}`)
  assert.ok(fee <= size * rate * 1.45, `${label}: fee ${fee} is the chosen ${rate} per byte on ${size}, not a fixed minimum`)
  assert.ok(psbt.txOutputs.some(output => Number(output.value) > 0), `${label}: a value output remains`)
}

for (const [coin, { rates, perByte }] of Object.entries(COINS)) {
  describe(`${coin} pays the chosen rate from the relay minimum up`, () => {
    for (const action of ACTIONS) {
      if (coin === 'doge' && SEGWIT_ONLY.includes(action.encoding)) continue
      for (const rate of rates) {
        it(`${action.name} at ${rate} per byte`, async () => {
          const list = await transactions(F.makeEncoder(coin), coin, action, rate * 1000)
          assert.strictEqual(list.length, action.encoding ? 2 : 1)
          list.forEach((psbt, i) => assertPaysRate(psbt, rate, perByte, `transaction ${i + 1}`))
        })
      }
    }

    it('charges an explicit fee at the relay minimum exactly, and refuses one unit less', async () => {
      const action = { outs: pay }
      const encoder = F.makeEncoder(coin)
      const minimum = (await F.create(encoder, request(coin, action, { feePerKb: perByte * 1000 }))).fee
      const exact = await F.create(encoder, request(coin, action, { fee: minimum }))
      assert.strictEqual(exact.fee, minimum)
      assert.ok(!(exact.warnings || []).some(item => item.code.startsWith('FEE_RAISED_')))
      await assert.rejects(F.create(encoder, request(coin, action, { fee: minimum - 1 })), (err) => {
        assert.ok(err instanceof RangeError)
        assert.strictEqual(err.message, `fee ${minimum - 1} is below the node relay minimum ${minimum} base units for a ~${minimum / perByte}-byte transaction`)
        return true
      })
    })

    it('refuses a rate under the relay minimum and names it', async () => {
      await assert.rejects(F.create(F.makeEncoder(coin), request(coin, { outs: pay }, { feePerKb: perByte * 1000 - 100 })),
        /^(RangeError|ParamRangeError|Error): feePerKb \d+ base units\/kB produces fee \d+, below the node relay minimum \d+ base units/)
    })

    it('takes the minimum from the node, not from a fixed rate', async () => {
      const relay = perByte / 10 * 1000 / 1e8
      const [psbt] = await transactions(F.makeEncoder(coin, { relay }), coin, { outs: pay }, perByte * 200)
      const { fee, vsize } = F.account(psbt)
      assert.ok(Number(fee) < vsize * perByte && Number(fee) >= vsize * perByte / 5, `fee ${fee} on ${vsize} bytes`)
    })
  })

  describe(`${coin} MULTISIGN pays for the signature operations a node counts`, () => {
    for (const length of [26, 156]) {
      for (const rate of rates) {
        it(`${length + 14}-byte action at ${rate} per byte`, async () => {
          const res = await F.create(F.makeEncoder(coin), request(coin,
            { data: 'BROADCAST|0|0|' + 'x'.repeat(length), encoding: 'MULTISIGN' }, { feePerKb: rate * 1000 }))
          const size = countedSize(res.psbt)
          const { fee, vsize } = F.account(res.psbt)
          assert.ok(size > vsize, 'the signature operations outweigh the bytes')
          assert.ok(Number(fee) >= size * perByte, `fee ${fee} relays ${size} counted bytes`)
          assert.ok(Number(fee) >= vsize * rate, `fee ${fee} meets the rate on ${vsize} bytes`)
          const raised = (res.warnings || []).find(item => item.code === 'FEE_RAISED_TO_RELAY_MINIMUM')
          assert.strictEqual(Boolean(raised), vsize * rate < size * perByte, 'a raise is reported, and only a raise')
          if (raised) assert.match(raised.message, new RegExp(`to ${fee} base units, the least a node relays`))
        })
      }
    }
  })
}

for (const coin of ['btc', 'ltc']) {
  describe(`${coin} envelope cancel pays the chosen rate`, () => {
    for (const rate of COINS[coin].rates) {
      it(`${rate} per byte`, async () => {
        const encoder = F.makeEncoder(coin)
        const { envelope } = await F.create(encoder, request(coin, ACTIONS[10], { feePerKb: 5000 }))
        const { commitTxid, commitVout, commitValue, internalPubkey, tapleafHash } = envelope
        const cancel = await encoder.createEnvelopeCancelTransaction({ commitTxid, commitVout, commitValue: 50000 + commitValue,
          internalPubkey, tapleafHash, destination: F.p2pkhAddr(coin), feePerKb: rate * 1000 })
        assertPaysRate(cancel.psbt, rate, 1, 'cancel')
      })
    }
  })
}
