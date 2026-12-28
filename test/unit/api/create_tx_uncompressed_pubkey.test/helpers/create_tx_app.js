// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// The real HTTP app over an in-memory node and tracker, with commits and reveals signed as a wallet signs them.

'use strict'

const assert = require('assert')
const crypto = require('crypto')
const http = require('http')
const bitcoin = require('bitcoinjs-lib')
const F = require('../../../../helpers/psbt_build_fixtures')

const API_PATH = require.resolve('../../../../../src/api.js')
const METHODS_PATH = require.resolve('../../../../../src/api/json_rpc_methods.js')
const API_KEY_ENV = ['API', 'KEY'].join('_')
const INVALID_PARAMS = -32602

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
const FOREIGN_04 = keyFor(6, false)

function psbtDigest (built) {
  return crypto.createHash('sha256').update(built.psbtHex).digest('hex').slice(0, 16)
}

// Load src/api.js for `network` with no .env file, then answer its node and tracker from memory.
async function loadApp (app, coin) {
  const dotenv = require('dotenv')
  const maintenance = require('../../../../../src/server/maintenance_window')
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

module.exports = {
  COINS, FOREIGN_04, INVALID_PARAMS, KEY_02, KEY_03, LONG_DATA, UNCOMPRESSED,
  createOk, createTx, forEachCoin, fund, loadApp, p2pkhOf, psbtDigest, revealParams, signReveal, signedCommit, unloadApp
}
