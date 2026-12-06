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
const bitcoin = require('bitcoinjs-lib')
const path = require('path')
const networks = require('../../../../src/build/crypto_networks')
const { OperationalError } = require('../../../../src/build/errors')
const { parsePreviousTransaction } = require('../../../../src/build/mweb_transaction')
const { siblingCheckout, skipOrFail } = require('../../../helpers/sibling_checkout')
const { factory, DOGE, LTC, buildDoge, buildLtc } = require('./helpers')
const { makeEncoder, makeLegacyUtxo, makeSegwitUtxo, makeTrackerEnvelope, PUBKEY_BUF, TXID_A } = factory

const VALUE = 100000000
const HOGEX_TXID = '4c2393b5f649cf651ef0a55aef7688ce87c3cf137faf5af9a6ba311bbde53419'
const HOGEX_HEX = '020000000008012beb4a8a05f0ecd5c58e183dfac4bd750de5bbd40f41e4a99ec16f25427ab506' +
  '0000000000ffffffff01ba3c2a7f9d28000022582089e183a8217880feb0fa0dee7fce949b7d1dab12be24029f701dca1c9873c25b0000000000'
const DECODER_FILE = path.join(
  process.env.XCHAIN_DECODER_DIR || path.join(__dirname, '..', '..', '..', '..', '..', 'xchain-decoder'),
  'src', 'chain', 'XChainBlockDecoder.js'
)

function parentTransaction(withWitness) {
  const tx = new bitcoin.Transaction()
  tx.version = 2
  tx.addInput(Buffer.alloc(32, 0x11), 0)
  if (withWitness) tx.setWitness(0, [Buffer.from('aa', 'hex')])
  const script = bitcoin.payments.p2pkh({ pubkey: PUBKEY_BUF, network: networks.getBitcoinJsNetwork(LTC) }).output
  tx.addOutput(script, VALUE)
  return tx
}

function mwebForm(tx, withWitness, body = Buffer.from([0x00])) {
  const full = tx.toBuffer()
  const bare = tx.clone()
  bare.ins.forEach(input => { input.witness = [] })
  const legacy = bare.toBuffer()
  const inputsAndOutputs = legacy.subarray(4, legacy.length - 4)
  const witness = withWitness ? full.subarray(6 + inputsAndOutputs.length, full.length - 4) : Buffer.alloc(0)
  return Buffer.concat([
    full.subarray(0, 4), Buffer.from([0x00, withWitness ? 0x09 : 0x08]),
    inputsAndOutputs, witness, body, full.subarray(full.length - 4),
  ]).toString('hex')
}

function attachHex(encoder, hex) {
  encoder.connector.getTransactionHex = async () => hex
}

function assertUnparseable(build) {
  return assert.rejects(build, (err) => {
    assert.ok(err instanceof OperationalError)
    assert.strictEqual(err.xchainCode, 'PREV_TX_UNPARSEABLE')
    assert.ok(!(err instanceof RangeError))
    return true
  })
}

function registerBuildCases() {
  it('normalizes the real HogEx fixture to its Litecoin transaction id', () => {
    const parsed = parsePreviousTransaction(HOGEX_HEX, 'mweb', HOGEX_TXID)
    assert.strictEqual(parsed.tx.getId(), HOGEX_TXID)
    assert.strictEqual(bitcoin.Transaction.fromBuffer(parsed.bytes).getId(), HOGEX_TXID)
  })

  it('builds a legacy input from an MWEB-flagged parent and attaches canonical bytes', async () => {
    const parent = parentTransaction(false)
    const encoder = makeEncoder(LTC)
    const utxo = makeLegacyUtxo(parent.getId(), 0, VALUE)
    attachHex(encoder, mwebForm(parent, false))

    const result = await buildLtc(encoder, [utxo], false)
    const attached = result.psbt.data.inputs[0].nonWitnessUtxo
    assert.strictEqual(bitcoin.Transaction.fromBuffer(attached).getId(), parent.getId())
    assert.strictEqual(attached.toString('hex'), parent.toHex())
  })

  it('builds an attached segwit input with witness and a non-null MWEB body', async () => {
    const parent = parentTransaction(true)
    const encoder = makeEncoder(LTC)
    const utxo = makeSegwitUtxo(parent.getId(), 0, VALUE)
    attachHex(encoder, mwebForm(parent, true, Buffer.from('01020304', 'hex')))

    const result = await buildLtc(encoder, [utxo], true)
    const attached = result.psbt.data.inputs[0].nonWitnessUtxo
    assert.strictEqual(bitcoin.Transaction.fromBuffer(attached).getId(), parent.getId())
    assert.deepStrictEqual(bitcoin.Transaction.fromBuffer(attached).ins[0].witness, parent.ins[0].witness)
  })
}

function registerRefusalCases() {
  it('refuses an MWEB-shaped parent on a non-MWEB coin for caller and tracker inputs', async () => {
    const parent = parentTransaction(false)
    const flagged = mwebForm(parent, false)
    const caller = makeEncoder(DOGE)
    attachHex(caller, flagged)
    await assertUnparseable(() => buildDoge(caller, [makeLegacyUtxo(parent.getId(), 0, VALUE)]))

    const tracker = makeEncoder(DOGE)
    const row = makeLegacyUtxo(parent.getId(), 0, VALUE)
    tracker.utxoTrackerConnector.getUtxosFromAddress = async () => makeTrackerEnvelope([row])
    attachHex(tracker, flagged)
    await assertUnparseable(() => buildDoge(tracker, null))
  })

  it('refuses a flagged parent whose canonical txid differs from the outpoint', async () => {
    const parent = parentTransaction(false)
    const encoder = makeEncoder(LTC)
    attachHex(encoder, mwebForm(parent, false))
    await assertUnparseable(() => buildLtc(encoder, [makeLegacyUtxo(TXID_A, 0, VALUE)], false))
  })

  it('keeps the existing amount-mismatch refusal after a flagged parent parses', async () => {
    const parent = parentTransaction(false)
    const encoder = makeEncoder(LTC)
    attachHex(encoder, mwebForm(parent, false))
    await assert.rejects(
      () => buildLtc(encoder, [makeLegacyUtxo(parent.getId(), 0, VALUE - 1)], false),
      /states value 99999999 but the previous transaction pays 100000000/
    )
  })
}

function registerParityCase() {
  it('matches the decoder reader on flagged txids, outputs, and witness', function () {
    const sibling = siblingCheckout(__dirname, DECODER_FILE)
    if (!sibling.usable) {
      return skipOrFail(this, sibling, 'the encoder/decoder MWEB transaction parity guard')
    }
    const XChainBlockDecoder = require(sibling.path)
    const decoder = new XChainBlockDecoder(LTC)
    const cases = [
      [parentTransaction(false), false, Buffer.from([0x00])],
      [parentTransaction(true), true, Buffer.from('01020304', 'hex')],
    ]
    for (const [parent, withWitness, body] of cases) {
      const hex = mwebForm(parent, withWitness, body)
      const local = parsePreviousTransaction(hex, 'mweb', parent.getId()).tx
      const twin = decoder.transactionFromHex(hex)
      assert.strictEqual(local.getId(), twin.getId())
      assert.deepStrictEqual(local.outs, twin.outs)
      assert.deepStrictEqual(local.ins.map(input => input.witness), twin.ins.map(input => input.witness))
    }
  })
}

describe('prev-out value check: Litecoin MWEB parents', () => {
  registerBuildCases()
  registerRefusalCases()
  registerParityCase()
})
