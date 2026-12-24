// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

// create_tx for a reveal requested by address when its commit does not plainly show the caller's key: refused
// where only a compressed key would relay, and unchanged everywhere else.

'use strict'

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const F = require('../../../helpers/psbt_build_fixtures')
const {
  COINS, FOREIGN_04, INVALID_PARAMS, KEY_02, KEY_03, LONG_DATA, UNCOMPRESSED, createOk, createTx, forEachCoin,
  fund, loadApp, p2pkhOf, psbtDigest, revealParams, signReveal, signedCommit, unloadApp
} = require('./helpers/create_tx_app')

// Coins of another key pay for the commit, so its inputs never show the key behind the address.
forEachCoin('a reveal by address whose commit other coins paid for', (app, coin) => {
  const FUNDERS = { 'another key': KEY_03, 'another uncompressed key': FOREIGN_04, 'the compressed form of the key': KEY_02 }
  const address = () => p2pkhOf(app, UNCOMPRESSED).address
  const foreignCommit = (funder, params) =>
    signedCommit(app, funder, { utxos: fund(app, p2pkhOf(app, funder).output), encoding: 'P2SH', ...params })
  const payment = () => ({ customOutputs: [{ address: p2pkhOf(app, KEY_03).address, value: 2 * app.encoder.outputFloor }] })

  for (const [name, funder] of Object.entries(FUNDERS)) {
    for (const [shape, extra] of [['no payment', () => ({})], ['a payment', payment]]) {
      // A BTC payment leaves its unswept surplus as fee, which covers the longer key.
      const relays = shape === 'a payment' && coin.network.startsWith('bitcoin')
      it(`${name}, ${shape}: ${relays ? 'relays' : 'refuses'} at the relay rate, and the key hex builds a reveal that relays`, async () => {
        const commit = await foreignCommit(funder, { pubkey: address(), feePerKb: coin.relay, ...extra() })
        const params = { feePerKb: coin.relay, change: address(), ...extra() }
        const { result, error } = await createTx(app, revealParams(commit, { pubkey: address(), ...params }))
        if (!error) {
          const psbt = bitcoin.Psbt.fromHex(result.psbt, { network: app.encoder.network })
          const { fee, owed } = signReveal({ psbt }, UNCOMPRESSED, coin.relay)
          assert.ok(relays && fee >= owed, `not refused: the reveal pays ${fee} against a relay minimum of ${owed}`)
        } else {
          assert.ok(!relays, error.message)
          assert.strictEqual(error.code, INVALID_PARAMS, error.message)
          assert.match(error.message, /commit inputs do not show the public key.*send the public key hex/)
        }

        const reveal = await createOk(app, revealParams(commit, { pubkey: UNCOMPRESSED.hex, ...params }))
        const { fee, owed } = signReveal(reveal, UNCOMPRESSED, coin.relay)
        assert.ok(fee >= owed, `reveal pays ${fee} of ${owed}`)
      })
    }

    it(`${name}: builds above the relay rate, where the reveal relays for either key length`, async () => {
      const commit = await foreignCommit(funder, { pubkey: address(), feePerKb: coin.rate })
      const reveal = await createOk(app, revealParams(commit, { pubkey: address(), feePerKb: coin.rate }))
      const { fee, owed } = signReveal(reveal, UNCOMPRESSED, coin.relay)
      assert.ok(fee >= owed, `reveal pays ${fee}, under the relay minimum ${owed}`)
    })
  }

  for (const [shape, extra] of [['no payment', () => ({})], ['a payment', payment]]) {
    const relays = shape === 'a payment' && coin.network.startsWith('bitcoin')
    it(`a commit made with the key hex, ${shape}: ${relays ? 'relays' : 'refuses'} the reveal by address at the relay rate`, async () => {
      const commit = await foreignCommit(KEY_03, { pubkey: UNCOMPRESSED.hex, feePerKb: coin.relay, ...extra() })
      const params = { feePerKb: coin.relay, change: address(), ...extra() }
      const { result, error } = await createTx(app, revealParams(commit, { pubkey: address(), ...params }))
      if (!error) {
        const psbt = bitcoin.Psbt.fromHex(result.psbt, { network: app.encoder.network })
        const { fee, owed } = signReveal({ psbt }, UNCOMPRESSED, coin.relay)
        assert.ok(relays && fee >= owed, `not refused: the reveal pays ${fee} against a relay minimum of ${owed}`)
      } else {
        assert.ok(!relays, error.message)
        assert.strictEqual(error.code, INVALID_PARAMS, error.message)
        assert.match(error.message, /commit inputs do not show the public key.*send the public key hex/)
      }

      const reveal = await createOk(app, revealParams(commit, { pubkey: UNCOMPRESSED.hex, ...params }))
      const { fee, owed } = signReveal(reveal, UNCOMPRESSED, coin.relay)
      assert.ok(fee >= owed, `reveal pays ${fee} of ${owed}`)
    })
  }

  it('builds the recorded transactions for a compressed key paid for by another key', async () => {
    const pubkey = p2pkhOf(app, KEY_02).address
    const commit = await foreignCommit(KEY_03, { pubkey, feePerKb: coin.rate })
    const reveal = await createOk(app, revealParams(commit, { pubkey, feePerKb: coin.rate }))
    assert.strictEqual([commit, reveal].map(psbtDigest).join(' '), RECORDED_FOREIGN[coin.network])
  })

  it('builds the recorded transactions at the relay rate when a commit input shows the compressed key', async () => {
    const pubkey = p2pkhOf(app, KEY_02).address
    const kinds = coin.network.startsWith('dogecoin') ? ['p2pkh'] : ['p2pkh', 'p2wpkh']
    const digests = []
    for (const kind of kinds) {
      const source = F.paymentFor(kind, coin.network, KEY_02.publicKey)
      const commit = await signedCommit(app, KEY_02, { pubkey, feePerKb: coin.relay, encoding: 'P2SH', utxos: fund(app, source.output) })
      const reveal = await createOk(app, revealParams(commit, { pubkey, feePerKb: coin.relay }))
      digests.push([commit, reveal].map(psbtDigest).join(' '))
    }
    assert.deepStrictEqual(digests, RECORDED_SHOWN[coin.network])
  })
})

forEachCoin('a reveal by address whose request or unsigned commit settles the key', (app, coin) => {
  const pair = async (key, script, extra = {}) => {
    const request = { pubkey: p2pkhOf(app, key).address, feePerKb: coin.relay, encoding: 'P2SH', ...extra }
    const commit = await createOk(app, { data: LONG_DATA, change: request.pubkey, utxos: fund(app, script), ...request })
    commit.tx = F.unsignedTx(commit)
    return { commit, response: await createTx(app, revealParams(commit, { change: request.pubkey, ...request })) }
  }
  const digests = ({ commit, response }) => {
    assert.ok(!response.error, response.error && response.error.message)
    return [commit, { psbtHex: response.result.psbt }].map(psbtDigest).join(' ')
  }

  it('builds the recorded transactions when compressedPubKey is the key behind the address', async () => {
    const pubkey = p2pkhOf(app, KEY_02).address
    const request = { pubkey, compressedPubKey: KEY_02.hex, feePerKb: coin.relay, encoding: 'P2SH' }
    const commit = await signedCommit(app, KEY_03, { ...request, utxos: fund(app, p2pkhOf(app, KEY_03).output) })
    const reveal = await createOk(app, revealParams(commit, request))
    assert.strictEqual([commit, reveal].map(psbtDigest).join(' '), RECORDED_SETTLED[coin.network].compressedPubKey)
  })

  it('builds the recorded draft from an unsigned legacy commit, whose txid signing will change', async () => {
    assert.strictEqual(digests(await pair(KEY_02, p2pkhOf(app, KEY_02).output)), RECORDED_SETTLED[coin.network].draft)
  })

  if (coin.network.startsWith('dogecoin')) return

  it('builds the recorded transactions from an unsigned commit that spends the P2WPKH coins of the key', async () => {
    const script = F.paymentFor('p2wpkh', coin.network, KEY_02.publicKey).output
    assert.strictEqual(digests(await pair(KEY_02, script)), RECORDED_SETTLED[coin.network].ownSegwit)
  })

  it('refuses an unsigned commit that spends the segwit coins of another key, or coins the node cannot read', async () => {
    const script = F.paymentFor('p2wpkh', coin.network, KEY_03.publicKey).output
    const { commit, response } = await pair(UNCOMPRESSED, script)
    app.prevTxs.clear()
    const unread = await createTx(app, revealParams(commit, { pubkey: p2pkhOf(app, UNCOMPRESSED).address, feePerKb: coin.relay }))
    for (const { error } of [response, unread]) {
      assert.ok(error, 'the reveal was not refused')
      assert.strictEqual(error.code, INVALID_PARAMS, error.message)
      assert.match(error.message, /commit inputs do not show the public key/)
    }
  })
})

// A bech32 address names a compressed key by itself, whoever paid for the commit.
describe('bitcoin-regtest create_tx over HTTP: a reveal by bech32 address whose commit other coins paid for', function () {
  const app = {}
  before(() => loadApp(app, COINS[0]))
  after(() => unloadApp(app))

  it('builds the recorded transactions at the relay rate', async () => {
    const pubkey = F.paymentFor('p2wpkh', app.coin.network, KEY_02.publicKey).address
    const utxos = fund(app, p2pkhOf(app, KEY_03).output)
    const commit = await signedCommit(app, KEY_03, { pubkey, feePerKb: app.coin.relay, encoding: 'P2SH', utxos })
    const reveal = await createOk(app, revealParams(commit, { pubkey, feePerKb: app.coin.relay }))
    assert.strictEqual([commit, reveal].map(psbtDigest).join(' '), RECORDED_FOREIGN.bech32)
  })
})

// Commit and reveal digests of compressed keys, recorded before 04 keys were accepted.
const RECORDED_FOREIGN = {
  'bitcoin-regtest': '5f89a3e1906b37e3 2f589476efcffd2e',
  'dogecoin-regtest': '05a422b78ce00eed 14f56fe573a999b7',
  bech32: 'f2622a0e2588709a 7ab3721ccf2c54bf'
}
const RECORDED_SETTLED = {
  'bitcoin-regtest': {
    compressedPubKey: 'f2622a0e2588709a 5262702d8c687d94',
    draft: 'd9a6b05c190b3a4f 3e5fe32fb7564cc3',
    ownSegwit: '1bd6ee4c8fc3911c f3cf7265d7b21497'
  },
  'dogecoin-regtest': { compressedPubKey: '2f4178462ead43a4 0e33b217bff6eff6', draft: '62cc50531fc5fc78 639867a49aa743b8' }
}
const RECORDED_SHOWN = {
  'bitcoin-regtest': ['d9a6b05c190b3a4f 7ce5a0af2cd4fe69', '1bd6ee4c8fc3911c a1fac609ea1fc610'],
  'dogecoin-regtest': ['62cc50531fc5fc78 37c3b4a740612f61']
}
