// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.
//
// Regression coverage for the M-11 encoder half (2026-07-08): the encoder
// consumes the utxo-tracker's per-response freshness surface (a `sync`
// sibling field on get_utxos: {tracker_height, node_height, lag, synced},
// added to the tracker in ce16bdd) and refuses to select from a stale view
// instead of risking an already-spent or missing UTXO.

const assert = require('assert')
const {
  TXID_A,
  makeUtxo,
  makeEncoder,
  getTestAddress
} = require('../integration/helpers/utxoFactory')
const XChainEncoder = require('../../src/XChainEncoder')

function stubSync(encoder, sync) {
  encoder.utxoTrackerConnector.getUtxosFromAddress = async () => ({
    utxos: [makeUtxo('bitcoin-regtest', TXID_A, 0, 100000000)],
    sync
  })
}

function build(encoder, address) {
  return encoder.createTransaction(
    null, address, null, 'test', null, 10000, false, null, address,
    null, null, null, true, 0.00001
  )
}

describe('M-11 (encoder half): utxo-tracker freshness gate', () => {

  describe('stale gate fires', () => {
    it('throws UTXO_TRACKER_STALE when the tracker reports synced=false', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      const address = getTestAddress('bitcoin-regtest')
      encoder.utxoTrackerConnector.getUtxosFromAddress = async () => ({
        utxos: [makeUtxo('bitcoin-regtest', TXID_A, 0, 100000000)],
        sync: { tracker_height: 90, node_height: 100, lag: 10, synced: false }
      })

      await assert.rejects(
        () => encoder.createTransaction(
          null, address, null, 'test', null, 10000, false, null, address,
          null, null, null, true, 0.00001
        ),
        (err) => err.operational === true &&
                 err.xchainCode === 'UTXO_TRACKER_STALE' &&
                 err.details.lag === 10 &&
                 err.details.tracker_height === 90 &&
                 err.details.node_height === 100
      )
    })

    it('throws UTXO_TRACKER_STALE when lag exceeds the configured threshold, even if synced=true', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      const address = getTestAddress('bitcoin-regtest')
      // synced=true here to isolate the lag-threshold branch from the
      // tracker's own synced verdict: our default threshold (2) is tighter
      // than a hypothetical tracker-side verdict that considers lag=5 fine.
      encoder.utxoTrackerConnector.getUtxosFromAddress = async () => ({
        utxos: [makeUtxo('bitcoin-regtest', TXID_A, 0, 100000000)],
        sync: { tracker_height: 95, node_height: 100, lag: 5, synced: true }
      })

      await assert.rejects(
        () => encoder.createTransaction(
          null, address, null, 'test', null, 10000, false, null, address,
          null, null, null, true, 0.00001
        ),
        (err) => err.operational === true &&
                 err.xchainCode === 'UTXO_TRACKER_STALE' &&
                 err.details.lag === 5
      )
    })
  })
})

describe('M-11 (encoder half): utxo-tracker freshness gate', () => {
  describe('stale gate fires', () => {

    it('respects a custom UTXO_TRACKER_MAX_LAG_BLOCKS threshold passed to the constructor', async () => {
      // lag=3 would fail the default threshold (2) but passes a wider one (5).
      const encoder = new XChainEncoder(
        'bitcoin-regtest', '127.0.0.1', '8333', 'rpc', 'rpc', '', '', null, undefined, 5
      )
      const address = getTestAddress('bitcoin-regtest')
      encoder.connector = {
        getFeePerKilobyte: async () => 0.00001,
        getNetworkInfo: async () => ({ relayfee: 0.00001 }),
        getTransactionHex: async () => null,
        isRegtest: async () => true
      }
      encoder.utxoTrackerConnector = {
        getUtxosFromAddress: async () => ({
          utxos: [makeUtxo('bitcoin-regtest', TXID_A, 0, 100000000)],
          sync: { tracker_height: 97, node_height: 100, lag: 3, synced: true }
        })
      }

      const result = await encoder.createTransaction(
        null, address, null, 'test', null, 10000, false, null, address,
        null, null, null, true, 0.00001
      )
      assert.ok(result.psbt, 'a lag under the custom threshold must build normally')
    })
  })
})

describe('M-11 (encoder half): utxo-tracker freshness gate', () => {
  // The gate used to read only `synced` and an upper lag bound, so three views
  // the tracker itself considers unusable reached input selection on the
  // money path: one it halted on, one whose committed tip sits above the node's, and
  // one whose mempool index is still empty and cannot filter an already-spent
  // confirmed output.
  describe('unusable-source gates fire', () => {
    it('throws UTXO_TRACKER_HALTED when the tracker halted, even at lag 0 and synced=true', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      const address = getTestAddress('bitcoin-regtest')
      stubSync(encoder, {
        tracker_height: 100, node_height: 100, lag: 0, synced: true, mempool_ready: true,
        halted: true, halt_reason: 'rolled back past the recovery window'
      })

      await assert.rejects(
        () => build(encoder, address),
        (err) => err.operational === true &&
                 err.xchainCode === 'UTXO_TRACKER_HALTED' &&
                 err.details.halt_reason === 'rolled back past the recovery window'
      )
    })

    it('throws UTXO_TRACKER_NOT_READY while the mempool has not reconverged', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      const address = getTestAddress('bitcoin-regtest')
      // Exactly the post-restart window: block sync is done, the mempool index is not.
      stubSync(encoder, {
        tracker_height: 100, node_height: 100, lag: 0, synced: true, mempool_ready: false
      })

      await assert.rejects(
        () => build(encoder, address),
        (err) => err.operational === true &&
                 err.xchainCode === 'UTXO_TRACKER_NOT_READY' &&
                 err.details.lag === 0
      )
    })
  })
})

describe('M-11 (encoder half): utxo-tracker freshness gate', () => {
  describe('unusable-source gates fire', () => {

    it('throws UTXO_TRACKER_STALE when the tracker is ahead of the node (negative lag)', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      const address = getTestAddress('bitcoin-regtest')
      stubSync(encoder, {
        tracker_height: 1000, node_height: 900, lag: -100, synced: true, mempool_ready: true
      })

      await assert.rejects(
        () => build(encoder, address),
        (err) => err.operational === true &&
                 err.xchainCode === 'UTXO_TRACKER_STALE' &&
                 err.details.lag === -100 &&
                 /orphaned/.test(err.message)
      )
    })

    // The shape a FIXED tracker actually publishes at lag -100: its own floor
    // de-asserts synced and mempool_ready together, so both refusals are eligible and
    // the ordering decides which cause the operator is told. It must be the node
    // regression, not mempool reconvergence, which is merely collateral.
    it('names the orphaned view, not mempool readiness, when both are de-asserted', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      const address = getTestAddress('bitcoin-regtest')
      stubSync(encoder, {
        tracker_height: 1000, node_height: 900, lag: -100, synced: false, mempool_ready: false
      })

      await assert.rejects(
        () => build(encoder, address),
        (err) => err.operational === true &&
                 err.xchainCode === 'UTXO_TRACKER_STALE' &&
                 /orphaned/.test(err.message)
      )
    })
  })
})

describe('M-11 (encoder half): utxo-tracker freshness gate', () => {
  describe('unusable-source gates fire', () => {

    // The gate ships ahead of the fleet, so a tracker whose sync sibling predates
    // these fields must keep serving rather than being refused wholesale.
    it('fails open for a tracker whose sync sibling carries neither field', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      const address = getTestAddress('bitcoin-regtest')
      stubSync(encoder, { tracker_height: 100, node_height: 100, lag: 0, synced: true })

      const result = await build(encoder, address)
      assert.ok(result.psbt, 'absent halted/mempool_ready must not block an older tracker')
    })

    it('builds normally once the mempool has reconverged and the tracker is running', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      const address = getTestAddress('bitcoin-regtest')
      stubSync(encoder, {
        tracker_height: 100, node_height: 100, lag: 0, synced: true, mempool_ready: true
      })

      const result = await build(encoder, address)
      assert.ok(result.psbt)
    })
  })
})

describe('M-11 (encoder half): utxo-tracker freshness gate', () => {

  describe('lag below threshold passes', () => {
    it('builds normally when lag is under the default 2-block threshold', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      const address = getTestAddress('bitcoin-regtest')
      encoder.utxoTrackerConnector.getUtxosFromAddress = async () => ({
        utxos: [makeUtxo('bitcoin-regtest', TXID_A, 0, 100000000)],
        sync: { tracker_height: 99, node_height: 100, lag: 1, synced: true }
      })

      const result = await encoder.createTransaction(
        null, address, null, 'test', null, 10000, false, null, address,
        null, null, null, true, 0.00001
      )
      assert.ok(result.psbt, 'lag within threshold and synced=true must not gate')
    })

    it('builds normally at exactly the threshold (lag == 2 is not "above")', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      const address = getTestAddress('bitcoin-regtest')
      encoder.utxoTrackerConnector.getUtxosFromAddress = async () => ({
        utxos: [makeUtxo('bitcoin-regtest', TXID_A, 0, 100000000)],
        sync: { tracker_height: 98, node_height: 100, lag: 2, synced: true }
      })

      const result = await encoder.createTransaction(
        null, address, null, 'test', null, 10000, false, null, address,
        null, null, null, true, 0.00001
      )
      assert.ok(result.psbt, 'lag exactly at the threshold must not gate')
    })
  })
})

describe('M-11 (encoder half): utxo-tracker freshness gate', () => {

  describe('absent freshness surface passes (backward compat)', () => {
    it('builds normally when the tracker response has no sync field (pre-ce16bdd tracker)', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      const address = getTestAddress('bitcoin-regtest')
      encoder.utxoTrackerConnector.getUtxosFromAddress = async () => ({
        utxos: [makeUtxo('bitcoin-regtest', TXID_A, 0, 100000000)]
        // no `sync` key at all
      })

      const result = await encoder.createTransaction(
        null, address, null, 'test', null, 10000, false, null, address,
        null, null, null, true, 0.00001
      )
      assert.ok(result.psbt, 'an older tracker with no freshness surface must fail open')
    })

    it('builds normally when sync is present but lag is null (unknown, not "above")', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      const address = getTestAddress('bitcoin-regtest')
      encoder.utxoTrackerConnector.getUtxosFromAddress = async () => ({
        utxos: [makeUtxo('bitcoin-regtest', TXID_A, 0, 100000000)],
        sync: { tracker_height: -1, node_height: -1, lag: null, synced: true }
      })

      const result = await encoder.createTransaction(
        null, address, null, 'test', null, 10000, false, null, address,
        null, null, null, true, 0.00001
      )
      assert.ok(result.psbt, 'an unknown (null) lag must not be treated as exceeding the threshold')
    })
  })
})

describe('M-11 (encoder half): utxo-tracker freshness gate', () => {

  describe('caller-supplied UTXOs bypass the gate', () => {
    it('never consults or gates on the tracker when UTXOs are explicitly provided', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      const address = getTestAddress('bitcoin-regtest')
      const utxo = makeUtxo('bitcoin-regtest', TXID_A, 0, 100000000)
      let trackerCalled = false
      encoder.utxoTrackerConnector.getUtxosFromAddress = async () => {
        trackerCalled = true
        // Even a maximally stale response must never be consulted here.
        return { utxos: [utxo], sync: { tracker_height: 0, node_height: 1000, lag: 1000, synced: false } }
      }

      const result = await encoder.createTransaction(
        [utxo], address, null, 'test', null, 10000, false, null, address,
        null, null, null, true, 0.00001
      )
      assert.ok(result.psbt)
      assert.strictEqual(trackerCalled, false, 'explicit coin-control must skip the tracker entirely')
    })
  })
})

// Check that a typed freshness refusal from the connector reaches the caller unchanged,
// so the RPC layer can still map its xchainCode and lag details without a live tracker.
describe('M-11 (encoder half): typed tracker refusal', () => {
  it('preserves a freshness code raised by the connector on the default profile', async () => {
    const { OperationalError } = require('../../src/build/errors')
    const encoder = makeEncoder('bitcoin-regtest')
    const address = getTestAddress('bitcoin-regtest')
    encoder.utxoTrackerConnector.getUtxosFromAddress = async () => {
      throw new OperationalError('UTXO_TRACKER_STALE', 'tracker view is stale', { lag: 3 })
    }

    await assert.rejects(
      () => build(encoder, address),
      err => err.operational === true && err.xchainCode === 'UTXO_TRACKER_STALE' && err.details.lag === 3
    )
  })
})

describe('M-11 (encoder half): utxo-tracker freshness gate', () => {

  describe('api.js maps UTXO_TRACKER_STALE to -32010', () => {
    const { OperationalError } = require('../../src/build/errors')
    const { createJsonRpcController } = require('../../src/api/json_rpc_methods')
    const address = getTestAddress('bitcoin-regtest')

    it('forwards the stale-tracker error with a machine-readable reason and lag details', async () => {
      const encoder = makeEncoder('bitcoin-regtest')
      encoder.createTransactionBy = async () => {
        throw new OperationalError('UTXO_TRACKER_STALE',
          'utxo-tracker view is stale (lag 10 blocks, exceeds 2-block threshold); refusing to select utxos from it',
          { lag: 10, tracker_height: 90, node_height: 100 })
      }
      // Build the controller from a local encoder rather than src/api.js, which constructs
      // one from env at load time; this keeps the test free of process-wide env setup.
      const jsonRpcController = createJsonRpcController({ NETWORK: 'bitcoin-regtest', encoder, configuration: {} })

      let caught
      try {
        await jsonRpcController.create_tx({ pubkey: address, data: 'SEND' })
      } catch (e) {
        caught = e
      }
      assert.ok(caught, 'create_tx should reject')
      assert.strictEqual(caught.code, -32010)
      assert.strictEqual(caught.data.reason, 'UTXO_TRACKER_STALE')
      assert.strictEqual(caught.data.lag, 10)
      assert.strictEqual(caught.data.tracker_height, 90)
      assert.strictEqual(caught.data.node_height, 100)
      assert.ok(/stale/.test(caught.message))
    })
  })
})
