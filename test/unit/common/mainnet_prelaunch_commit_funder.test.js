// Copyright (c) 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const ecc = require('tiny-secp256k1')
const { ECPairFactory } = require('ecpair')
const seeds = require('../../../src/common/prelaunch_seed_sources')
const { commitFunder } = require('../../../src/common/prelaunch_input_source')
const { makeEncoder } = require('../../integration/helpers/utxoFactory')

bitcoin.initEccLib(ecc)
const ECPair = ECPairFactory(ecc)
const KEY = ECPair.fromPrivateKey(Buffer.alloc(32, 19))
const OTHER = ECPair.fromPrivateKey(Buffer.alloc(32, 23))
const ENV = 'ENCODER_MAINNET_PRELAUNCH_OVERRIDE'
const BEFORE = 1798761599 * 1000
const DOGE_SEED = 'DAirdrop9CmEXL2YVb8sMxGztswhi51G3h'
const DATA = 'SEND|1|XCHAIN' + '|1|1XChain3M4uRwcHqt4XuhVBUQ8cL4qQsA'.repeat(4)

let realNow, savedOverride

// Load the controller with one extra BTC seed: no test holds a key to a listed BTC address.
function controllerFor (encoder, networkName, extraSeed) {
  const paths = ['common/config', 'api/prelaunch_admission', 'api/json_rpc_methods']
    .map(name => require.resolve('../../../src/' + name))
  const cached = paths.map(path => require.cache[path])
  const real = seeds.isPrelaunchSeedSource
  seeds.isPrelaunchSeedSource = (source, coin) => (coin === 'BTC' && source === extraSeed) || real(source, coin)
  paths.forEach(path => { delete require.cache[path] })
  try {
    return require('../../../src/api/json_rpc_methods').createJsonRpcController({ encoder, NETWORK: networkName })
  } finally {
    seeds.isPrelaunchSeedSource = real
    paths.forEach((path, i) => {
      if (cached[i]) require.cache[path] = cached[i]
      else delete require.cache[path]
    })
  }
}

function addressOf (key, network, kind = 'p2pkh') {
  const pubkey = Buffer.from(key.publicKey)
  if (kind === 'p2pkh') return bitcoin.payments.p2pkh({ pubkey, network }).address
  if (kind === 'p2wpkh') return bitcoin.payments.p2wpkh({ pubkey, network }).address
  return bitcoin.payments.p2sh({ redeem: bitcoin.payments.p2wpkh({ pubkey, network }), network }).address
}

// Mock a node that knows only the transaction funding the commit, and records every lookup.
function fixture (networkName, funder, extraSeed) {
  const encoder = makeEncoder(networkName)
  const script = bitcoin.address.toOutputScript(funder, encoder.network)
  const funding = new bitcoin.Transaction()
  funding.addInput(Buffer.alloc(32, 0x11), 0)
  funding.addOutput(script, 1000000000)
  const lookups = []
  const answer = async txid => {
    lookups.push(txid)
    if (txid !== funding.getId()) throw new Error('unknown transaction ' + txid)
    return funding.toHex()
  }
  encoder.connector.getTransactionHex = answer
  encoder.connector.getBlockCount = async () => 10000000
  const utxo = { txid: funding.getId(), vout: 0, value: 1000000000, confirmations: 6, scriptPubKey: script.toString('hex') }
  return { encoder, utxo, funding, lookups, answer, controller: controllerFor(encoder, networkName, extraSeed) }
}

// Build the commit with the guard lifted, so a test judges only the reveal.
async function buildCommit (fx, params) {
  const saved = process.env[ENV]
  process.env[ENV] = '1'
  try {
    const commit = await fx.controller.create_tx(params)
    return bitcoin.Psbt.fromHex(commit.psbt, { network: fx.encoder.network })
  } finally {
    if (saved === undefined) delete process.env[ENV]
    else process.env[ENV] = saved
    fx.lookups.length = 0
  }
}

// Return the BTC two-step reveal request for a commit funded by `funder` and an envelope keyed to `key`.
async function envelopeReveal (fx, funder, { key = KEY, data = DATA } = {}) {
  const base = {
    pubkey: funder, data, change: funder, unconfirmed: true, feePerKb: 5000, compress: false,
    utxos: [fx.utxo], encoding: 'TAPROOT', compressedPubKey: Buffer.from(key.publicKey).toString('hex')
  }
  const psbt = await buildCommit(fx, { ...base, options: { twoStepEnvelope: true } })
  psbt.signAllInputs({ publicKey: Buffer.from(KEY.publicKey), sign: hash => Buffer.from(KEY.sign(hash)) })
  const envelopeCommitHex = psbt.finalizeAllInputs().extractTransaction(true).toHex()
  return { ...base, options: { envelopeCommitHex } }
}

// Return the DOGE chunk reveal request for a commit whose chunks are keyed to `caller`.
async function chunkReveal (fx, caller, data = DATA) {
  const base = { pubkey: caller, data, change: caller, unconfirmed: true, feePerKb: 100000, compress: false, encoding: 'P2SH' }
  const psbt = await buildCommit(fx, { ...base, utxos: [fx.utxo] })
  const commit = psbt.data.globalMap.unsignedTx.tx
  return { ...base, p2shHash: commit.getId(), p2shHex: commit.toHex() }
}

// Return the BTC P2WSH reveal request for a commit funded by `funder` and keyed to `key`.
async function p2wshReveal (fx, funder, key = KEY) {
  const base = {
    pubkey: Buffer.from(key.publicKey).toString('hex'), data: DATA, change: funder,
    unconfirmed: true, feePerKb: 5000, compress: false, encoding: 'P2WSH'
  }
  const psbt = await buildCommit(fx, { ...base, utxos: [fx.utxo] })
  psbt.signAllInputs({ publicKey: Buffer.from(KEY.publicKey), sign: hash => Buffer.from(KEY.sign(hash)) })
  const commit = psbt.finalizeAllInputs().extractTransaction(true)
  return { ...base, p2shHash: commit.getId(), p2shHex: commit.toHex() }
}

function isPrelaunch (err) {
  assert.strictEqual(err.code, -32010)
  assert.strictEqual(err.data.reason, 'MAINNET_PRELAUNCH')
  return true
}

function spentTxid (result) {
  return Buffer.from(bitcoin.Psbt.fromHex(result.psbt).txInputs[0].hash).reverse().toString('hex')
}

function freezeBeforeLaunch () {
  realNow = Date.now
  savedOverride = process.env[ENV]
  Date.now = () => BEFORE
  delete process.env[ENV]
}

function restoreClock () {
  Date.now = realNow
  if (savedOverride === undefined) delete process.env[ENV]
  else process.env[ENV] = savedOverride
}

const BTC = bitcoin.networks.bitcoin
const BTC_ADDRESS = addressOf(KEY, BTC)
const BTC_SEGWIT = addressOf(KEY, BTC, 'p2wpkh')
const BTC_NESTED = addressOf(KEY, BTC, 'p2sh-p2wpkh')

function registerFunderHooks() {
  beforeEach(freezeBeforeLaunch)

  afterEach(restoreClock)
}

describe('mainnet prelaunch reveal admission by commit funder', () => {
    registerFunderHooks();

  for (const [kind, funder] of [['P2PKH', BTC_ADDRESS], ['P2WPKH', BTC_SEGWIT], ['P2SH-P2WPKH', BTC_NESTED]]) {
    it('admits a two-step envelope reveal whose commit a ' + kind + ' seed source funded', async () => {
      const fx = fixture('bitcoin-mainnet', funder, funder)
      const reveal = await envelopeReveal(fx, funder)
      const result = await fx.controller.create_tx(reveal)
      assert.strictEqual(spentTxid(result), bitcoin.Transaction.fromHex(reveal.options.envelopeCommitHex).getId())
      assert.deepStrictEqual(fx.lookups, [fx.funding.getId()])
    })
  }

  for (const [kind, funder] of [['P2PKH', BTC_ADDRESS], ['P2WPKH', BTC_SEGWIT], ['P2SH-P2WPKH', BTC_NESTED]]) {
    it('admits a P2WSH chunk reveal whose commit a ' + kind + ' seed source funded', async () => {
      const fx = fixture('bitcoin-mainnet', funder, funder)
      const reveal = await p2wshReveal(fx, funder)
      const result = await fx.controller.create_tx(reveal)
      assert.strictEqual(spentTxid(result), reveal.p2shHash)
      assert.deepStrictEqual(fx.lookups, [fx.funding.getId()])
    })
  }

  it('admits a DOGE P2SH chunk reveal whose commit a listed seed source funded', async () => {
    const fx = fixture('dogecoin-mainnet', DOGE_SEED)
    const reveal = await chunkReveal(fx, DOGE_SEED)
    const result = await fx.controller.create_tx(reveal)
    assert.strictEqual(spentTxid(result), reveal.p2shHash)
    assert.deepStrictEqual(fx.lookups, [fx.funding.getId()])
  })

  it('refuses a two-step envelope reveal whose commit an unlisted address funded', async () => {
    const fx = fixture('bitcoin-mainnet', BTC_ADDRESS)
    await assert.rejects(fx.controller.create_tx(await envelopeReveal(fx, BTC_ADDRESS)), isPrelaunch)
    assert.deepStrictEqual(fx.lookups, [fx.funding.getId()])
  })

  it('refuses a DOGE P2SH chunk reveal whose commit an unlisted address funded', async () => {
    const fx = fixture('dogecoin-mainnet', addressOf(KEY, makeEncoder('dogecoin-mainnet').network))
    const reveal = await chunkReveal(fx, addressOf(KEY, fx.encoder.network))
    await assert.rejects(fx.controller.create_tx(reveal), isPrelaunch)
    assert.deepStrictEqual(fx.lookups, [fx.funding.getId()])
  })

  it('refuses a seed-funded envelope reveal whose leaf key does not control the funder', async () => {
    const fx = fixture('bitcoin-mainnet', BTC_ADDRESS, BTC_ADDRESS)
    const reveal = await envelopeReveal(fx, BTC_ADDRESS, { key: OTHER })
    await assert.rejects(fx.controller.create_tx(reveal), isPrelaunch)
  })

  it('refuses a seed-funded DOGE chunk reveal whose carrier key does not control the funder', async () => {
    const fx = fixture('dogecoin-mainnet', DOGE_SEED)
    const reveal = await chunkReveal(fx, addressOf(OTHER, fx.encoder.network))
    await assert.rejects(fx.controller.create_tx(reveal), isPrelaunch)
  })
})

describe('mainnet prelaunch reveal admission by commit funder', () => {
    registerFunderHooks();

  it('refuses a P2WSH chunk reveal whose commit an unlisted address funded', async () => {
    const fx = fixture('bitcoin-mainnet', BTC_SEGWIT)
    await assert.rejects(fx.controller.create_tx(await p2wshReveal(fx, BTC_SEGWIT)), isPrelaunch)
    assert.deepStrictEqual(fx.lookups, [fx.funding.getId()])
  })

  it('refuses a seed-funded P2WSH chunk reveal whose carrier key does not control the funder', async () => {
    const fx = fixture('bitcoin-mainnet', BTC_SEGWIT, BTC_SEGWIT)
    await assert.rejects(fx.controller.create_tx(await p2wshReveal(fx, BTC_SEGWIT, OTHER)), isPrelaunch)
  })
})

describe('mainnet prelaunch reveal admission fails closed', () => {
  beforeEach(freezeBeforeLaunch)
  afterEach(restoreClock)

  it('refuses an envelope reveal while the funding lookup fails, then admits the same reveal', async () => {
    const fx = fixture('bitcoin-mainnet', BTC_ADDRESS, BTC_ADDRESS)
    const reveal = await envelopeReveal(fx, BTC_ADDRESS)
    fx.encoder.connector.getTransactionHex = async () => { throw new Error('node down') }
    await assert.rejects(fx.controller.create_tx(reveal), isPrelaunch)
    fx.encoder.connector.getTransactionHex = fx.answer
    assert.match((await fx.controller.create_tx(reveal)).psbt, /^[0-9a-f]+$/)
  })

  it('refuses a DOGE chunk reveal when the funding lookup fails', async () => {
    const fx = fixture('dogecoin-mainnet', DOGE_SEED)
    const reveal = await chunkReveal(fx, DOGE_SEED)
    fx.encoder.connector.getTransactionHex = async () => { throw new Error('node down') }
    await assert.rejects(fx.controller.create_tx(reveal), isPrelaunch)
  })

  it('refuses a P2WSH chunk reveal when the funding lookup fails', async () => {
    const fx = fixture('bitcoin-mainnet', BTC_SEGWIT, BTC_SEGWIT)
    const reveal = await p2wshReveal(fx, BTC_SEGWIT)
    fx.encoder.connector.getTransactionHex = async () => { throw new Error('node down') }
    await assert.rejects(fx.controller.create_tx(reveal), isPrelaunch)
  })

  it('refuses a reveal when the funding lookup outlasts the build deadline', async () => {
    const fx = fixture('dogecoin-mainnet', DOGE_SEED)
    const reveal = await chunkReveal(fx, DOGE_SEED)
    fx.encoder.createTxDeadlineMs = 300
    fx.encoder.connector.getTransactionHex = () => new Promise(() => {})
    await assert.rejects(fx.controller.create_tx(reveal), isPrelaunch)
  })

  it('names no funder when the stated commit is not the one input 0 spends', async () => {
    const fx = fixture('bitcoin-mainnet', BTC_ADDRESS, BTC_ADDRESS)
    const reveal = await envelopeReveal(fx, BTC_ADDRESS)
    const psbt = bitcoin.Psbt.fromHex((await fx.controller.create_tx(reveal)).psbt, { network: fx.encoder.network })
    assert.strictEqual(await commitFunder(psbt, fx.encoder, reveal), BTC_ADDRESS)
    const other = bitcoin.Transaction.fromHex(reveal.options.envelopeCommitHex)
    other.locktime = 1
    assert.strictEqual(await commitFunder(psbt, fx.encoder, { options: { envelopeCommitHex: other.toHex() } }), null)
  })

  it('names no funder when a P2WSH reveal states a different commit', async () => {
    const fx = fixture('bitcoin-mainnet', BTC_SEGWIT, BTC_SEGWIT)
    const reveal = await p2wshReveal(fx, BTC_SEGWIT)
    const result = await fx.controller.create_tx(reveal)
    const psbt = bitcoin.Psbt.fromHex(result.psbt, { network: fx.encoder.network })
    assert.strictEqual(await commitFunder(psbt, fx.encoder, reveal), BTC_SEGWIT)
    const other = bitcoin.Transaction.fromHex(reveal.p2shHex)
    other.locktime = 1
    assert.strictEqual(await commitFunder(psbt, fx.encoder, { ...reveal, p2shHex: other.toHex() }), null)
  })
})

describe('mainnet prelaunch reveal admission leaves other builds alone', () => {
  beforeEach(freezeBeforeLaunch)
  afterEach(restoreClock)

  it('builds a testnet reveal from an unlisted funder without looking the funder up', async () => {
    const funder = addressOf(KEY, makeEncoder('bitcoin-testnet').network)
    const fx = fixture('bitcoin-testnet', funder)
    assert.match((await fx.controller.create_tx(await envelopeReveal(fx, funder))).psbt, /^[0-9a-f]+$/)
    assert.deepStrictEqual(fx.lookups, [])
  })

  it('builds a reveal under the operator override without looking the funder up', async () => {
    const fx = fixture('bitcoin-mainnet', BTC_ADDRESS)
    const reveal = await envelopeReveal(fx, BTC_ADDRESS)
    process.env[ENV] = '1'
    assert.match((await fx.controller.create_tx(reveal)).psbt, /^[0-9a-f]+$/)
    assert.deepStrictEqual(fx.lookups, [])
  })

  it('builds a validator action reveal from an unlisted funder without looking the funder up', async () => {
    const fx = fixture('bitcoin-mainnet', BTC_ADDRESS)
    const reveal = await envelopeReveal(fx, BTC_ADDRESS, { data: 'ANCHOR|0|' + 'x'.repeat(100) })
    assert.match((await fx.controller.create_tx(reveal)).psbt, /^[0-9a-f]+$/)
    assert.deepStrictEqual(fx.lookups, [])
  })

  it('refuses an ordinary build from an unlisted source with no lookup beyond its own input', async () => {
    const fx = fixture('bitcoin-mainnet', BTC_ADDRESS)
    await assert.rejects(fx.controller.create_tx({
      pubkey: BTC_ADDRESS, data: 'SEND|0|XCHAIN|1|' + BTC_ADDRESS, change: BTC_ADDRESS,
      utxos: [fx.utxo], unconfirmed: true, feePerKb: 5000
    }), isPrelaunch)
    assert.deepStrictEqual(fx.lookups, [fx.funding.getId()])
  })
})
