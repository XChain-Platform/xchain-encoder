// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// Every mix of rate source and node state at the two steps of a commit and reveal, on
// the three mainnets. Each pair must end in one of two ways: a reveal that leaves a value
// output and pays what the node takes at that moment, or a refusal. A client that builds
// the reveal first has sent nothing then; one that already sent the commit can build the
// reveal again once the minimum falls. An outputless reveal counts as a refusal, since it
// carries a warning and no signer of ours accepts it, and only where the money set aside
// cannot both relay and leave an output.

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const TxSizeEstimator = require('../../../src/build/tx_size_estimator')
const { createJsonRpcController } = require('../../../src/api/json_rpc_methods')
const { logger } = require('../../../src/XChainEncoder/constants')
const { PUBKEY_BUF, TXID_A, makeEncoder, attachPrevTxs, getTestAddress } = require('../../integration/helpers/utxoFactory')

// Node answers in coin per kB: [target 1, 3, 6, 12], then its mempool minimum and bytes.
const state = (rates, min, bytes) => ({ 1: rates[0], 3: rates[1], 6: rates[2], 12: rates[3], min, bytes })
const DOGE = [0.5072055, 0.5072055, 0.01002762, 0.01002762]
const CHAINS = {
  dogecoin: {
    relay: 0.001,
    typed: [1000, 3000, 60000],
    states: {
      quiet: state(DOGE, 0.001, 18146),
      full: state(DOGE, 0.001, 5000000),
      unread: state(DOGE, null, null),
      raised: state(DOGE, 0.02, 300000000),
      raisedFar: state(DOGE, 0.1, 300000000),
      spike: state([1.2, 0.9, 0.6, 0.55], 0.3, 300000000)
    }
  },
  litecoin: {
    relay: 0.00001,
    typed: [1, 5, 60],
    states: {
      quiet: state([0.00000998, 0.00000998, 0.00000998, 0.00000998], 0.00001, 108983),
      busy: state([0.0004, 0.00022, 0.00012, 0.0001], 0.00005, 300000000),
      raisedFar: state([0.00000998, 0.00000998, 0.00000998, 0.00000998], 0.002, 300000000)
    }
  },
  bitcoin: {
    relay: 0.000001,
    typed: [1, 5, 60],
    states: {
      quiet: state([0.00000234, 0.00000234, 0.00000202, 0.00000202], 0.000001, 41191374),
      busy: state([0.00085, 0.0006, 0.00035, 0.0003], 0.0001, 300000000),
      raisedFar: state([0.000001, 0.000001, 0.000001, 0.000001], 0.0002, 300000000)
    }
  }
}

function setup (coin) {
  const network = coin + '-mainnet'
  const encoder = makeEncoder(network)
  const segwit = encoder.network.supportsSegwit !== false
  const script = bitcoin.payments[segwit ? 'p2wpkh' : 'p2pkh']({ pubkey: PUBKEY_BUF, network: encoder.network }).output
  const utxo = { txid: TXID_A, vout: 0, value: '100000000000', confirmations: 6, scriptPubKey: script.toString('hex') }
  attachPrevTxs(encoder, [utxo], network)
  const node = {}
  Object.assign(encoder.connector, {
    getNetworkInfo: async () => ({ relayfee: CHAINS[coin].relay }),
    getFeePerKilobyte: async target => node[target],
    getBlockCount: async () => 10000000,
    getMempoolInfo: async () => {
      if (node.bytes === null) throw new Error('no answer')
      return { bytes: node.bytes, mempoolminfee: node.min }
    }
  })
  return { network, encoder, node, utxo, signatureBytes: segwit ? 27 : 107 }
}

// The commit as its signer would hand it over, with placeholder bytes for the signature.
function commitOf (psbt, signatureBytes) {
  const tx = bitcoin.Transaction.fromBuffer(psbt.data.getTransaction())
  const size = tx.virtualSize() + signatureBytes
  const unlocking = [Buffer.concat([Buffer.from('3045022100', 'hex'), Buffer.alloc(32, 1), Buffer.from('0220', 'hex'), Buffer.alloc(32, 1), Buffer.from([1])]), PUBKEY_BUF]
  if (signatureBytes < 100) tx.setWitness(0, unlocking)
  else tx.setInputScript(0, bitcoin.script.compile(unlocking))
  return { tx, size }
}

// Builds one pair and returns how it ended: 'ok', 'refused', or 'under' with what it paid.
// `seen` keeps each quote, commit and end by the rates the sources came to, so a sweep
// builds every distinct pair once.
async function runPair (coin, encoding, bytes, [first, source1], [second, source2], seen = new Map()) {
  const once = async (key, make) => { if (!seen.has(key)) seen.set(key, await make()); return seen.get(key) }
  const { states, relay } = CHAINS[coin]
  const rateIn = (name, source) => source === 'none' ? null : typeof source === 'number' ? source * 1000
    : once(`${name} ${source}`, async () => {
      const { encoder, network, node } = setup(coin)
      Object.assign(node, states[name])
      return (await createJsonRpcController({ encoder, NETWORK: network }).estimate_fee())[source] * 1000
    })
  const leastIn = (name, size) => BigInt(Math.ceil(size * Math.round(Math.max(states[name].min || 0, relay) * 1e8) / 1000))

  const firstRate = await rateIn(first, source1)
  const { err, commit, tx, size } = await once(`commit ${first} ${firstRate}`, () => buildCommit(coin, encoding, bytes, first, firstRate))
  if (err) return { end: 'refused', at: 'commit', err }
  if (BigInt(commit.fee) < leastIn(first, size)) return { end: 'under', at: 'commit', paid: commit.fee, least: leastIn(first, size) }
  const secondRate = await rateIn(second, source2)
  return once(`${first} ${firstRate} then ${second} ${secondRate}`,
    () => buildReveal(coin, encoding, bytes, second, secondRate, tx, size => leastIn(second, size)))
}

// A fresh encoder whose node is in `name`, and its build call for this payload.
function builder (coin, encoding, bytes, name) {
  const { network, encoder, node, utxo, signatureBytes } = setup(coin)
  Object.assign(node, CHAINS[coin].states[name])
  const address = getTestAddress(network)
  const twoStep = encoding === 'TAPROOT'
  const caller = twoStep ? bitcoin.payments.p2wpkh({ pubkey: PUBKEY_BUF, network: encoder.network }).address
    : encoding === 'P2WSH' ? PUBKEY_BUF.toString('hex') : address
  const build = (utxos, hash, hex, feePerKb, options) => encoder.createTransaction(utxos, caller, null, 'x'.repeat(bytes), null,
    null, false, encoding, address, hash, hex, twoStep ? PUBKEY_BUF.toString('hex') : null, true, feePerKb, null, null, true, false, options)
  return { encoder, utxo, signatureBytes, twoStep, build }
}

async function buildCommit (coin, encoding, bytes, name, feePerKb) {
  const { build, utxo, twoStep, signatureBytes } = builder(coin, encoding, bytes, name)
  try {
    const commit = await build([utxo], null, null, feePerKb, twoStep ? { twoStepEnvelope: true } : {})
    return { commit, ...commitOf(commit.psbt, signatureBytes) }
  } catch (err) { return { err } }
}

async function buildReveal (coin, encoding, bytes, name, feePerKb, tx, least) {
  const { encoder, build, twoStep } = builder(coin, encoding, bytes, name)
  const sizes = []
  const watch = (owner, name) => {
    const real = owner[name]
    owner[name] = function (...args) { const n = real.apply(this, args); sizes.push(n); return n }
    return () => { owner[name] = real }
  }
  const undo = [watch(encoder, 'estimateP2shRevealTx'), watch(encoder, 'estimateP2wshRevealTx'), watch(TxSizeEstimator, 'estimateEnvelopeRevealTx')]
  let reveal
  try {
    reveal = twoStep ? await build([], null, null, feePerKb, { envelopeCommitHex: tx.toHex() })
      : await build([], tx.getId(), tx.toHex(), feePerKb, {})
  } catch (err) { return { end: 'refused', at: 'reveal', err } } finally { undo.forEach(f => f()) }
  const spent = bitcoin.Transaction.fromBuffer(reveal.psbt.data.getTransaction())
  const funded = spent.ins.reduce((sum, input) => sum + BigInt(tx.outs[input.index].value), 0n)
  const outputs = spent.outs.map(output => BigInt(output.value))
  const paid = funded - outputs.reduce((a, b) => a + b, 0n)
  if (!outputs.some(value => value > 0n)) {
    const warned = (reveal.warnings || []).some(w => w.code === 'REVEAL_LEG_UNDERSIZED')
    const couldRelay = funded - BigInt(encoder.outputFloor) >= least(Math.max(...sizes))
    return { end: warned && !couldRelay ? 'refused' : 'under', at: 'outputless', paid, least: least(Math.min(...sizes)) }
  }
  const needed = least(Math.max(...sizes))
  return { end: paid >= needed ? 'ok' : 'under', at: 'reveal', paid, least: needed, funded }
}

const CLEAR = /below the node relay minimum|REVEAL_LEGS_INSUFFICIENT|ENVELOPE_COMMIT_UNDERFUNDED/

async function sweep (coin, encoding, bytes) {
  const { states, typed } = CHAINS[coin]
  const sources = ['none', 'low', 'medium', 'high', ...typed]
  const tally = { ok: 0, refused: 0 }
  const wrong = []
  const seen = new Map()
  for (const s1 of Object.keys(states)) for (const s2 of Object.keys(states)) for (const a of sources) for (const b of sources) {
    const out = await runPair(coin, encoding, bytes, [s1, a], [s2, b], seen)
    const name = `${s1}/${a} then ${s2}/${b}`
    if (out.end === 'under') wrong.push(`${name}: ${out.at} pays ${out.paid}, the node takes ${out.least}`)
    else tally[out.end]++
    if (out.err && !CLEAR.test(out.err.message + ' ' + out.err.xchainCode)) wrong.push(`${name}: ${out.err.message}`)
    // The same answers and the same choice at both steps always complete, unless the choice itself is too low.
    if (s1 === s2 && a === b && out.end !== 'ok' && typeof a !== 'number') wrong.push(`${name}: steady pair ${out.end} at ${out.at}`)
  }
  return { tally, wrong }
}

// The other payload size of each carrier, run with TWO_STEP_ALL=1 to keep npm test short.
const MORE_SWEEPS = [['dogecoin', 'P2SH', 120], ['litecoin', 'P2SH', 1300], ['bitcoin', 'P2WSH', 120], ['litecoin', 'P2WSH', 1300]]

describe('two-step builds over every mix of rate and node state', function () {
  this.timeout(60000)
  let warn
  before(function () { warn = logger.warn; logger.warn = () => {} })
  after(function () { logger.warn = warn })

  for (const [coin, encoding, bytes] of [
    ['dogecoin', 'P2SH', 1300], ['bitcoin', 'P2SH', 1300], ['bitcoin', 'P2WSH', 1300],
    ['litecoin', 'P2WSH', 120], ['bitcoin', 'TAPROOT', 300], ['litecoin', 'TAPROOT', 300],
    ...(process.env.TWO_STEP_ALL ? MORE_SWEEPS : [])
  ]) {
    it(`${coin} ${encoding} with ${bytes} bytes never returns a reveal the node would refuse`, async function () {
      const { tally, wrong } = await sweep(coin, encoding, bytes)
      if (process.env.TWO_STEP_TALLY) console.log(JSON.stringify({ coin, encoding, bytes, ...tally, under: wrong.length, wrong: wrong.slice(0, 4) }))
      assert.deepStrictEqual(wrong, [])
      assert.ok(tally.ok > tally.refused / 4 && tally.refused > 0, JSON.stringify(tally))
    })
  }
})

describe('a rate that rises after the commit while the node takes what was set aside', function () {
  for (const coin of ['bitcoin', 'litecoin']) for (const encoding of ['P2SH', 'P2WSH']) {
    it(`keeps a value output on ${coin} ${encoding}`, async function () {
      const risen = { ...CHAINS[coin].states.busy, min: CHAINS[coin].relay }
      CHAINS[coin].states.risen = risen
      try {
        for (const source of ['low', 'medium', 'high']) {
          const out = await runPair(coin, encoding, 1300, ['quiet', source], ['risen', source])
          assert.strictEqual(out.end, 'ok', source)
          assert.ok(out.paid < out.funded)
        }
      } finally { delete CHAINS[coin].states.risen }
    })
  }
})

describe('a minimum that rises between a cheap Dogecoin commit and its reveal', function () {
  const pair = (source, second) => runPair('dogecoin', 'P2SH', 124, ['quiet', source], [second, source])

  for (const source of ['low', 'medium', 1000, 3000]) {
    it(`refuses the reveal at ${source} and asks for a new commit`, async function () {
      assert.strictEqual((await pair(source, 'quiet')).end, 'ok')
      const { end, at, err } = await pair(source, 'raisedFar')
      assert.deepStrictEqual([end, at, err.xchainCode], ['refused', 'reveal', 'REVEAL_LEGS_INSUFFICIENT'])
      assert.match(err.message, /if the commit is not sent yet, build it again/)
    })
  }

  it('lets the fast rate through', async function () {
    assert.strictEqual((await pair('high', 'raisedFar')).end, 'ok')
  })

  it('raises a low named rate to the minimum when the commit set enough aside', async function () {
    const out = await runPair('dogecoin', 'P2SH', 124, ['quiet', 'high'], ['raisedFar', 1000])
    assert.strictEqual(out.end, 'ok')
    assert.strictEqual(out.paid, out.least)
  })
})
