// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// create_tx for an uncompressed (04) public key, posted to the real HTTP app: the caller
// address, the carrier it may use, and reveal fees held to the size of signed transactions.

'use strict'

const assert = require('assert')
const crypto = require('crypto')
const http = require('http')
const bitcoin = require('bitcoinjs-lib')
const F = require('../../helpers/psbt_build_fixtures')

const API_PATH = require.resolve('../../../src/api.js')
const METHODS_PATH = require.resolve('../../../src/api/json_rpc_methods.js')
const API_KEY_ENV = ['API', 'KEY'].join('_')
const INVALID_PARAMS = -32602

// The most an estimate may exceed a signed chunk input: 8 bytes of margin, 3 of DER jitter.
const INPUT_SLACK = 11

// `relay` is the coin's minimum relay rate and `rate` a higher one, both in base units per kB.
const COINS = [
  { network: 'bitcoin-regtest', funding: 50000000, relay: 1000, rate: 20000 },
  { network: 'dogecoin-regtest', funding: 100000000000, relay: 100000, rate: 5000000 }
]

const LONG_DATA = 'BROADCAST|0|0|' + 'k'.repeat(3600)

function keyFor (scalar, compressed) {
  const secret = Buffer.concat([Buffer.alloc(31), Buffer.from([scalar])])
  const pair = F.ECPair.fromPrivateKey(secret, { compressed })
  const publicKey = Buffer.from(pair.publicKey)
  return { publicKey, hex: publicKey.toString('hex'), sign: (hash) => Buffer.from(pair.sign(hash)) }
}

const UNCOMPRESSED = keyFor(1, false)
const KEY_02 = keyFor(1, true)
const KEY_03 = keyFor(6, true)

// Load src/api.js for `network` with no .env file, then answer its node and tracker from memory.
async function loadApp (app, coin) {
  const dotenv = require('dotenv')
  const maintenance = require('../../../src/server/maintenance_window')
  const saved = { api: require.cache[API_PATH], methods: require.cache[METHODS_PATH],
    config: dotenv.config, read: maintenance.readMaintenanceWindow,
    network: process.env.NETWORK, key: process.env[API_KEY_ENV] }
  dotenv.config = () => ({ parsed: {} })
  maintenance.readMaintenanceWindow = async () => null
  process.env.NETWORK = coin.network
  delete process.env[API_KEY_ENV]
  delete require.cache[API_PATH]
  delete require.cache[METHODS_PATH]
  let api
  try {
    api = require(API_PATH)
  } finally {
    dotenv.config = saved.config
    maintenance.readMaintenanceWindow = saved.read
    if (saved.network === undefined) delete process.env.NETWORK
    else process.env.NETWORK = saved.network
    if (saved.key !== undefined) process.env[API_KEY_ENV] = saved.key
  }
  Object.assign(app, { coin, saved, encoder: api.encoder, trackerCalls: [], trackerUtxos: [], prevTxs: new Map() })
  api.encoder.connector = {
    assertNodeTier: async () => {},
    getFeePerKilobyte: async () => coin.rate / 1e8,
    getNetworkInfo: async () => ({ relayfee: coin.relay / 1e8 }),
    getTransactionHex: async (txid) => app.prevTxs.get(txid)
  }
  api.encoder.utxoTrackerConnector = {
    getUtxosFromAddress: async (address) => {
      app.trackerCalls.push(address)
      return { utxos: app.trackerUtxos }
    }
  }
  app.server = await new Promise(resolve => {
    const listener = api.app.listen(0, '127.0.0.1', () => resolve(listener))
  })
}

async function unloadApp (app) {
  await new Promise(resolve => app.server.close(resolve))
  delete require.cache[API_PATH]
  delete require.cache[METHODS_PATH]
  if (app.saved.api) require.cache[API_PATH] = app.saved.api
  if (app.saved.methods) require.cache[METHODS_PATH] = app.saved.methods
}

// Post one create_tx and return the JSON-RPC response body.
function createTx (app, params) {
  app.encoder.clearReservations()
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'create_tx', params })
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: app.server.address().port, path: '/', method: 'POST',
      agent: false, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (err) { reject(err) }
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}

async function createOk (app, params) {
  const { result, error } = await createTx(app, params)
  assert.ok(!error, error && `${error.code} ${error.message}`)
  return { ...result, psbtHex: result.psbt, psbt: bitcoin.Psbt.fromHex(result.psbt, { network: app.encoder.network }) }
}

function p2pkhOf (app, key) {
  return F.paymentFor('p2pkh', app.coin.network, key.publicKey)
}

function fund (app, script) {
  app.trackerCalls.length = 0
  app.trackerUtxos = [F.utxoFor(app.prevTxs, script, app.coin.funding, 'create-tx-pubkey')]
  return app.trackerUtxos
}

// Push the signature, the key and the redeem script, as a wallet finalizes a chunk input.
function finalizeChunk (index, input) {
  const { signature, pubkey } = input.partialSig[0]
  return { finalScriptSig: bitcoin.script.compile([signature, pubkey, input.redeemScript].map((b) => Buffer.from(b))) }
}

// Build and sign a P2SH commit from the caller's P2PKH coins.
async function signedCommit (app, key, { pubkey, feePerKb, data = LONG_DATA, ...rest }) {
  const source = p2pkhOf(app, key)
  fund(app, source.output)
  const commit = await createOk(app, { pubkey, data, change: source.address, feePerKb, ...rest })
  commit.psbt.signAllInputs(key)
  commit.psbt.finalizeAllInputs()
  return { ...commit, tx: commit.psbt.extractTransaction(true) }
}

function revealParams (commit, { pubkey, feePerKb, data = LONG_DATA, ...rest }) {
  return { pubkey, data, feePerKb, encoding: 'P2SH', p2shHash: commit.tx.getId(), p2shHex: commit.tx.toHex(), ...rest }
}

// Sign a built reveal and set what it pays beside what its real size owes.
function signReveal (reveal, key, feePerKb) {
  const fee = Number(F.feeOf(reveal.psbt))
  reveal.psbt.signAllInputs(key)
  reveal.psbt.data.inputs.forEach((_, i) => reveal.psbt.finalizeInput(i, finalizeChunk))
  const tx = reveal.psbt.extractTransaction(true)
  return { tx, fee, owed: Math.ceil(tx.byteLength() * feePerKb / 1000) }
}

function forEachCoin (title, body) {
  for (const coin of COINS) {
    describe(`${coin.network} create_tx over HTTP: ${title}`, function () {
      const app = {}
      before(() => loadApp(app, coin))
      after(() => unloadApp(app))
      body(app, coin)
    })
  }
}

forEachCoin('an uncompressed public key', (app, coin) => {
  for (const feePerKb of [coin.relay, coin.rate]) {
    it(`funds from the P2PKH address and prices the reveal at its signed size at ${feePerKb} per kB`, async () => {
      const source = p2pkhOf(app, UNCOMPRESSED)
      const commit = await signedCommit(app, UNCOMPRESSED, { pubkey: UNCOMPRESSED.hex, feePerKb })
      assert.deepStrictEqual(app.trackerCalls, [source.address])
      assert.strictEqual(commit.encoding, 'P2SH')

      const reveal = await createOk(app, revealParams(commit, { pubkey: UNCOMPRESSED.hex, feePerKb }))
      const { tx, fee, owed } = signReveal(reveal, UNCOMPRESSED, feePerKb)
      const sweep = tx.outs.find((out) => Number(out.value) > 0)
      assert.strictEqual(bitcoin.address.fromOutputScript(sweep.script, app.encoder.network), source.address)

      // The estimate reserves a 43-byte output where the sweep is a 34-byte P2PKH one.
      const slack = Math.ceil((INPUT_SLACK * tx.ins.length + 9) * feePerKb / 1000)
      assert.ok(fee >= owed, `reveal pays ${fee} of ${owed}`)
      assert.ok(fee <= Math.max(owed + slack + 1, app.encoder.dustAmount), `reveal pays ${fee} against ${owed}`)
    })
  }

  it('carries a short action in one OP_RETURN transaction', async () => {
    const commit = await signedCommit(app, UNCOMPRESSED, { pubkey: UNCOMPRESSED.hex, feePerKb: coin.rate, data: 'BROADCAST|0|0|hi', encoding: 'AUTO' })
    assert.strictEqual(commit.encoding, 'OP_RETURN')
    assert.ok(Number(commit.fee) >= Math.ceil(commit.tx.byteLength() * coin.rate / 1000))
  })

  it('selects P2SH under AUTO, whatever the signer supports', async () => {
    const tapscript = { compressedPubKey: KEY_02.hex, options: { signerSupportsTapscript: true } }
    for (const extra of [{}, tapscript]) {
      const commit = await signedCommit(app, UNCOMPRESSED, { pubkey: UNCOMPRESSED.hex, feePerKb: coin.rate, encoding: 'AUTO', ...extra })
      assert.strictEqual(commit.encoding, 'P2SH')
      const reveal = await createOk(app, revealParams(commit, { pubkey: UNCOMPRESSED.hex, feePerKb: coin.rate, encoding: 'AUTO', ...extra }))
      assert.strictEqual(reveal.encoding, 'P2SH')
    }
  })

  it('refuses an explicit segwit encoding before any coin is looked up', async () => {
    fund(app, p2pkhOf(app, UNCOMPRESSED).output)
    for (const encoding of ['P2WSH', 'TAPROOT']) {
      const { error } = await createTx(app, { pubkey: UNCOMPRESSED.hex, data: LONG_DATA, encoding,
        compressedPubKey: KEY_02.hex, change: p2pkhOf(app, UNCOMPRESSED).address, feePerKb: coin.rate })
      assert.ok(error, `${encoding} was not refused`)
      assert.strictEqual(error.code, INVALID_PARAMS, error.message)
      const reason = coin.network.startsWith('dogecoin') ? /no segwit support/ : /uncompressed public key.*use P2SH or AUTO/
      assert.match(error.message, reason)
    }
    assert.deepStrictEqual(app.trackerCalls, [])
  })
})

forEachCoin('a reveal given another form of the commit key', (app, coin) => {
  const FORMS = { key: () => UNCOMPRESSED.hex, address: () => p2pkhOf(app, UNCOMPRESSED).address }
  const payment = () => ({ customOutputs: [{ address: p2pkhOf(app, KEY_03).address, value: 2 * app.encoder.outputFloor }] })

  for (const [from, to] of [['key', 'address'], ['address', 'key'], ['address', 'address']]) {
    for (const [shape, extra] of [['no payment', () => ({})], ['a payment', payment]]) {
      for (const feePerKb of [coin.relay, coin.rate]) {
        it(`${from} then ${to} with ${shape} at ${feePerKb} per kB: an eight-chunk reveal relays and keeps a value output`, async () => {
          const commit = await signedCommit(app, UNCOMPRESSED, { pubkey: FORMS[from](), feePerKb, encoding: 'P2SH', ...extra() })
          const params = revealParams(commit, { pubkey: FORMS[to](), feePerKb, ...extra() })
          const reveal = await createOk(app, params)
          const { tx, fee, owed } = signReveal(reveal, UNCOMPRESSED, feePerKb)
          assert.ok(tx.outs.some((out) => Number(out.value) > 0), 'every unit of the legs went to the fee')
          const relayOwed = Math.ceil(tx.byteLength() * coin.relay / 1000)
          assert.ok(fee >= relayOwed, `reveal pays ${fee}, under the relay minimum ${relayOwed}`)
          const warned = (reveal.warnings || []).some((w) => /shortfall/.test(JSON.stringify(w)))
          assert.ok(fee >= owed || warned, `reveal pays ${fee} of ${owed} with no warning`)
          if (from === 'key') assert.ok(fee >= owed, `reveal pays ${fee} of ${owed}`)
        })
      }
    }
  }

  // One chunk funded by address at the relay rate can hold too little for the longer key and a sweep.
  it('address then address with one chunk at the relay rate: relays, and warns when no value output is left', async () => {
    const request = { pubkey: FORMS.address(), feePerKb: coin.relay, encoding: 'P2SH', data: 'BROADCAST|0|0|' + 'k'.repeat(455) }
    const commit = await signedCommit(app, UNCOMPRESSED, request)
    const reveal = await createOk(app, revealParams(commit, request))
    const { tx, fee, owed } = signReveal(reveal, UNCOMPRESSED, coin.relay)
    assert.ok(fee >= owed, `reveal pays ${fee} of ${owed}`)
    const keepsValue = tx.outs.some((out) => Number(out.value) > 0)
    assert.strictEqual(keepsValue, coin.network.startsWith('dogecoin'))
    assert.strictEqual(/REVEAL_LEG_UNDERSIZED/.test(JSON.stringify(reveal.warnings || [])), !keepsValue)
  })

  it('refuses the compressed form of the same key, whose hash the commit does not pay', async () => {
    const byUncompressed = await signedCommit(app, UNCOMPRESSED, { pubkey: UNCOMPRESSED.hex, feePerKb: coin.rate, encoding: 'P2SH' })
    const byCompressed = await signedCommit(app, UNCOMPRESSED, { pubkey: KEY_02.hex, feePerKb: coin.rate, encoding: 'P2SH' })
    for (const [commit, pubkey] of [[byUncompressed, KEY_02.hex], [byCompressed, UNCOMPRESSED.hex]]) {
      const { error } = await createTx(app, revealParams(commit, { pubkey, feePerKb: coin.rate }))
      assert.ok(error, 'the reveal was not refused')
      assert.strictEqual(error.code, INVALID_PARAMS, error.message)
      assert.match(error.message, /does not match the funded output/)
    }
  })
})

// The P2PKH address leaves the key form open until the signed commit pushes the key.
describe('bitcoin-regtest create_tx over HTTP: a P2WSH reveal by address', function () {
  const app = {}
  before(() => loadApp(app, COINS[0]))
  after(() => unloadApp(app))

  const commitAndReveal = async (key) => {
    const request = { pubkey: p2pkhOf(app, key).address, feePerKb: app.coin.rate, encoding: 'P2WSH' }
    const commit = await signedCommit(app, key, request)
    return createTx(app, revealParams(commit, request))
  }

  it('is refused when the commit was signed with an uncompressed key', async () => {
    const { error } = await commitAndReveal(UNCOMPRESSED)
    assert.ok(error, 'the reveal was not refused')
    assert.strictEqual(error.code, INVALID_PARAMS, error.message)
    assert.match(error.message, /uncompressed public key.*build the commit again with P2SH/)
  })

  it('still builds when the commit was signed with a compressed key', async () => {
    const { result, error } = await commitAndReveal(KEY_02)
    assert.ok(!error, error && error.message)
    assert.strictEqual(result.encoding, 'P2WSH')
  })
})

// Each message but the first was recorded before 04 keys were accepted; the code always was.
const MALFORMED = {
  'an off-curve 04 key': ['04' + 'a'.repeat(128), /^pubkey is not a valid secp256k1 point$/],
  'a 04 key one byte short': ['04' + 'a'.repeat(126), /^pubkey exceeds maximum length \(100\)$/],
  'a 04 key one byte long': ['04' + 'a'.repeat(130), /^pubkey exceeds maximum length \(100\)$/],
  'a 04 key with a non-hex character': [UNCOMPRESSED.hex.slice(0, -1) + 'g', /^pubkey exceeds maximum length \(100\)$/],
  'a hybrid 06 key': ['06' + UNCOMPRESSED.hex.slice(2), /^pubkey exceeds maximum length \(100\)$/],
  'a 04 prefix on a compressed length': ['04' + KEY_02.hex.slice(2), /^pubkey is neither a valid address for this network nor a public key hex$/],
  'an off-curve 02 key': ['02' + '0'.repeat(63) + '5', /^pubkey is not a valid secp256k1 point$/]
}

forEachCoin('keys and addresses that keep their behaviour', (app, coin) => {
  for (const [name, [pubkey, message]] of Object.entries(MALFORMED)) {
    it(`refuses ${name} as invalid params`, async () => {
      fund(app, p2pkhOf(app, KEY_02).output)
      const { error } = await createTx(app, { pubkey, data: LONG_DATA, change: p2pkhOf(app, KEY_02).address, feePerKb: coin.rate })
      assert.ok(error, 'the request was not refused')
      assert.strictEqual(error.code, INVALID_PARAMS, error.message)
      assert.match(error.message, message)
      assert.deepStrictEqual(app.trackerCalls, [])
    })
  }

  for (const [name, key] of [['02', KEY_02], ['03', KEY_03]]) {
    it(`builds the recorded transactions for a ${name} key and its P2PKH address`, async () => {
      assert.ok(key.hex.startsWith(name))
      const digests = []
      for (const pubkey of [key.hex, p2pkhOf(app, key).address]) {
        const commit = await signedCommit(app, key, { pubkey, feePerKb: coin.rate, encoding: 'P2SH' })
        digests.push(app.trackerCalls[0])
        const reveal = await createOk(app, revealParams(commit, { pubkey, feePerKb: coin.rate }))
        digests.push([commit, reveal].map((r) => crypto.createHash('sha256').update(r.psbtHex).digest('hex').slice(0, 16)).join(' '))
      }
      assert.deepStrictEqual(digests, RECORDED[coin.network][name])
    })
  }
})

// Tracker address and PSBT digests per identity form, recorded before 04 keys were accepted.
const RECORDED = {
  'bitcoin-regtest': {
    '02': ['bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080', 'e24d0e2da45f17d1 661741d420fff16d',
      'mrCDrCybB6J1vRfbwM5hemdJz73FwDBC8r', 'e24d0e2da45f17d1 d93c28d21864fb2d'],
    '03': ['bcrt1q0ldfeupqc9k2eaffep7cm6yml3ct3jwtxdz4jv', 'be4c41127d9ed135 9ae817de2d8e5893',
      'msAyzv88Kq9LnerNFqSYSiuetJdXxnzZ8w', 'be4c41127d9ed135 38b1fa479bcd4aec']
  },
  'dogecoin-regtest': {
    '02': ['mrCDrCybB6J1vRfbwM5hemdJz73FwDBC8r', '93c1f4f081cf9e7b 629f91ce5ca64d0e',
      'mrCDrCybB6J1vRfbwM5hemdJz73FwDBC8r', '93c1f4f081cf9e7b 629f91ce5ca64d0e'],
    '03': ['msAyzv88Kq9LnerNFqSYSiuetJdXxnzZ8w', 'b51ab33e74693a7d 0122dcfae8866fab',
      'msAyzv88Kq9LnerNFqSYSiuetJdXxnzZ8w', 'b51ab33e74693a7d 0122dcfae8866fab']
  }
}
