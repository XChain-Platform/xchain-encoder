// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// A mainnet envelope commit holds room for a reveal or cancel at a higher node minimum. The
// room comes out of change, and a reveal that does not need it pays it back.

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const { logger } = require('../../../src/XChainEncoder/constants')
const { PUBKEY_BUF, TXID_A, makeEncoder, attachPrevTxs } = require('../../integration/helpers/utxoFactory')

const RELAY = 0.00001
const FLOOR = { bitcoin: 546, litecoin: 5460 }
const PAD = { bitcoin: 0, litecoin: 5460 }

// A build call against a node whose mempool minimum is `minimum` base units per vB.
function builder (network, minimum, value) {
  const encoder = makeEncoder(network)
  const payment = bitcoin.payments.p2wpkh({ pubkey: PUBKEY_BUF, network: encoder.network })
  const utxo = { txid: TXID_A, vout: 0, value: String(value), confirmations: 6, scriptPubKey: payment.output.toString('hex') }
  attachPrevTxs(encoder, [utxo], network)
  Object.assign(encoder.connector, {
    getNetworkInfo: async () => ({ relayfee: RELAY }),
    getFeePerKilobyte: async () => RELAY,
    getBlockCount: async () => 10000000,
    getMempoolInfo: async () => ({ bytes: 1000, mempoolminfee: minimum * RELAY })
  })
  const build = (utxos, rate, options, { bytes = 200, fee = null, dust = null, change = payment.address } = {}) =>
    encoder.createTransaction(utxos, payment.address, null, 'x'.repeat(bytes), null, fee, false, 'TAPROOT', change,
      null, null, PUBKEY_BUF.toString('hex'), true, rate * 1000, dust, null, true, false, options)
  const cancel = (envelope, rate) => encoder.createEnvelopeCancelTransaction({ commitTxid: envelope.commitTxid,
    commitVout: envelope.commitVout, commitValue: envelope.commitValue, internalPubkey: envelope.internalPubkey,
    tapleafHash: envelope.tapleafHash, destination: payment.address, feePerKb: rate * 1000 })
  return { build, utxo, cancel, self: payment.output }
}

const valuesOf = psbt => psbt.txOutputs.map(output => Number(output.value))

async function commitOf (coin, rate, { value = 1000000000, suffix = '-mainnet', options = { twoStepEnvelope: true }, ...call } = {}) {
  const { build, utxo } = builder(coin + suffix, 1, value)
  const commit = await build([utxo], rate, options, call)
  const tx = bitcoin.Transaction.fromBuffer(commit.psbt.data.getTransaction())
  tx.setWitness(0, [Buffer.alloc(72, 1), PUBKEY_BUF])
  return { commit, hex: tx.toHex(), held: Number(tx.outs[0].value) }
}

async function revealOf (coin, rate, { hex, held }, { minimum = 1, suffix = '-mainnet', options = {}, ...call } = {}) {
  const reveal = await builder(coin + suffix, minimum, 1).build([], rate, { envelopeCommitHex: hex, ...options }, call)
  return { reveal, paid: held - valuesOf(reveal.psbt).reduce((a, b) => a + b, 0) }
}

// The reveal fee a one-step build charges at this rate, which a quiet two-step one must equal.
async function oneStepRevealFee (coin, rate, call) {
  const { build, utxo } = builder(coin + '-mainnet', 1, 1000000000)
  return (await build([utxo], rate, {}, call)).envelope.revealFee
}

function quietWarnings () {
  let warn
  before(function () { warn = logger.warn; logger.warn = () => {} })
  after(function () { logger.warn = warn })
}

for (const coin of ['bitcoin', 'litecoin']) {
  describe(`room for a higher minimum in a two-step envelope commit on ${coin}`, function () {
    quietWarnings()

    for (const bytes of [200, 7800]) {
      it(`reveals ${bytes} bytes committed at 1 per vB while the minimum is 1.1, 2 or 3`, async function () {
        const made = await commitOf(coin, 1, { bytes })
        const quiet = await oneStepRevealFee(coin, 1, { bytes })
        for (const minimum of [1.1, 2, 3]) {
          const { paid } = await revealOf(coin, 1, made, { minimum, bytes })
          assert.strictEqual(paid, Math.ceil(quiet * minimum - 1e-9))
        }
      })

      it(`charges a quiet reveal of ${bytes} bytes its own rate and pays the room back`, async function () {
        const made = await commitOf(coin, 1, { bytes })
        const quiet = await oneStepRevealFee(coin, 1, { bytes })
        const { reveal, paid } = await revealOf(coin, 1, made, { bytes })
        assert.strictEqual(paid, quiet)
        assert.strictEqual(made.commit.envelope.revealFee, quiet)
        assert.strictEqual(reveal.envelope.revealFee, quiet)
        assert.strictEqual(made.commit.envelope.commitValue, made.held)
        assert.strictEqual(made.held, Math.max(FLOOR[coin], 3 * quiet) + FLOOR[coin] + PAD[coin])
        assert.strictEqual(valuesOf(reveal.psbt)[0], made.held - quiet - PAD[coin])
      })
    }

    it('refuses the reveal with a clear reason once the minimum passes the room', async function () {
      const made = await commitOf(coin, 1, { bytes: 7800 })
      await assert.rejects(revealOf(coin, 1, made, { minimum: 3.1, bytes: 7800 }), { xchainCode: 'ENVELOPE_COMMIT_UNDERFUNDED' })
    })

    it('holds nothing extra on a test chain', async function () {
      for (const options of [{}, { twoStepEnvelope: true }]) {
        const made = await commitOf(coin, 1, { suffix: '-regtest', options })
        assert.strictEqual(made.held, made.commit.envelope.revealFee + FLOOR[coin] + PAD[coin])
      }
    })

    it('adds no room at a rate that already has it', async function () {
      const { commit, held } = await commitOf(coin, 5, { bytes: 7800 })
      assert.strictEqual(held, commit.envelope.revealFee + FLOOR[coin] + PAD[coin])
    })
  })
}

const pairOf = (coin, rate, call = {}) => commitOf(coin, rate, { options: {}, ...call })

for (const coin of ['bitcoin', 'litecoin']) {
  describe(`room for a higher minimum in a one-call envelope pair on ${coin}`, function () {
    quietWarnings()

    for (const bytes of [200, 1200, 7800]) {
      it(`reveals ${bytes} bytes again at a minimum of 2 or 3 after a commit at 1 per vB`, async function () {
        const made = await pairOf(coin, 1, { bytes })
        const quiet = made.commit.envelope.revealFee
        for (const minimum of [2, 3]) {
          const { paid } = await revealOf(coin, 1, made, { minimum, bytes })
          assert.strictEqual(paid, quiet * minimum)
        }
      })

      it(`cancels a commit of ${bytes} bytes at a minimum of 3 and returns all but the fee`, async function () {
        const { commit } = await pairOf(coin, 1, { bytes })
        const cancel = await builder(coin + '-mainnet', 3, 1).cancel(commit.envelope, 3)
        const back = valuesOf(cancel.psbt)
        for (const value of back) assert.ok(value >= FLOOR[coin])
        assert.strictEqual(back.reduce((a, b) => a + b, 0), commit.envelope.commitValue - cancel.fee)
      })

      it(`pays the room for ${bytes} bytes back to the sender in the reveal it returns`, async function () {
        const { self } = builder(coin + '-mainnet', 1, 1)
        const { commit, held } = await pairOf(coin, 1, { bytes })
        const { commit: plain } = await pairOf(coin, 1, { bytes, suffix: '-regtest' })
        const back = valuesOf(commit.revealPsbt)
        assert.strictEqual(commit.fee, plain.fee)
        assert.strictEqual(commit.envelope.revealFee, plain.envelope.revealFee)
        assert.strictEqual(commit.psbt.txOutputs.length, plain.psbt.txOutputs.length)
        assert.strictEqual(back.length, plain.revealPsbt.txOutputs.length)
        assert.strictEqual(held - back.reduce((a, b) => a + b, 0), commit.envelope.revealFee)
        assert.strictEqual(held, commit.envelope.commitValue)
        assert.strictEqual(held, Math.max(FLOOR[coin], 3 * plain.envelope.revealFee) + FLOOR[coin] + PAD[coin])
        for (const output of commit.revealPsbt.txOutputs) {
          assert.ok(Number(output.value) >= FLOOR[coin])
          assert.ok(Buffer.from(output.script).equals(Buffer.from(self)))
        }
      })
    }
  })
}

describe('room in an envelope commit when change is short', function () {
  quietWarnings()
  const FULL = 4 * 546
  let quietCommitFee
  before(async function () { quietCommitFee = (await commitOf('bitcoin', 1)).commit.fee })

  for (const [form, options] of [['two-step', { twoStepEnvelope: true }], ['one-call', {}]]) it(`holds only what change can spare in a ${form} commit, and a remainder too small to send as change`, async function () {
    for (let value = FULL - 1200; value <= FULL + 400; value += 50) {
      let plain
      try { plain = (await commitOf('bitcoin', 1, { value, options, suffix: '-regtest' })).commit } catch (err) { plain = err }
      const made = await commitOf('bitcoin', 1, { value, options }).catch(err => err)
      if (plain instanceof Error) { assert.strictEqual(made.message, plain.message); continue }
      const burnt = plain.psbt.txOutputs.length === 1 ? value - Number(plain.psbt.txOutputs[0].value) - quietCommitFee : 0
      const room = 546 - plain.envelope.revealFee
      assert.strictEqual(made.commit.fee, plain.fee - Math.min(burnt, room), `commit fee at ${value}`)
      assert.strictEqual(made.commit.psbt.txOutputs.length, plain.psbt.txOutputs.length)
      for (const output of valuesOf(made.commit.psbt)) assert.ok(output >= 546)
      assert.strictEqual((await revealOf('bitcoin', 1, made)).paid, plain.envelope.revealFee)
    }
  })

  it('still asks for a change address when the rest would be burnt', async function () {
    await assert.rejects(commitOf('bitcoin', 1, { value: 1600, change: null }), { xchainCode: 'CHANGE_ADDRESS_REQUIRED' })
  })
})

describe('what a two-step reveal keeps as fee beside the room', function () {
  quietWarnings()

  it('keeps the package prefund and pays back only the room', async function () {
    const { commit, hex, held } = await commitOf('bitcoin', 2, { bytes: 2000, fee: 170 })
    const quiet = await oneStepRevealFee('bitcoin', 2, { bytes: 2000 })
    assert.ok(commit.envelope.revealFee > quiet, 'the prefund did not fire')
    assert.strictEqual((await revealOf('bitcoin', 2, { hex, held }, { bytes: 2000 })).paid, commit.envelope.revealFee)
  })

  it('pays a higher named rate out of the room, and all of it at most', async function () {
    const made = await commitOf('bitcoin', 1, { bytes: 7800 })
    const quiet = await oneStepRevealFee('bitcoin', 1, { bytes: 7800 })
    assert.strictEqual((await revealOf('bitcoin', 2, made, { bytes: 7800 })).paid, 2 * quiet)
    assert.strictEqual((await revealOf('bitcoin', 9, made, { bytes: 7800 })).paid, 3 * quiet)
  })

  it('reports what a changed reveal dust does to the fee', async function () {
    const made = await commitOf('bitcoin', 1, { bytes: 7800, dust: 2000 })
    const say = async dust => {
      const { reveal, paid } = await revealOf('bitcoin', 1, made, { bytes: 7800, dust, options: { envelopeDust: 2000 } })
      return [paid, reveal.warnings.find(w => w.code === 'ENVELOPE_DUST_MISMATCH').message]
    }
    const quiet = made.commit.envelope.revealFee
    const [same, kept] = await say(2100)
    assert.strictEqual(same, quiet)
    assert.match(kept, /the reveal miner fee stays the same/)
    const [more, added] = await say(1900)
    assert.strictEqual(more, quiet + 100)
    assert.match(added, /100 satoshis becomes additional reveal miner fee/)
  })
})
