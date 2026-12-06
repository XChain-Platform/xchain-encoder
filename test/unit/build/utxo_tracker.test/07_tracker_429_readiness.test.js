// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

const assert = require('assert')
const { createServeReadiness } = require('../../../../src/api/serve_readiness')
const { axios, installAxiosHooks, makeTracker } = require('./helpers/support')

const ADDRESS = 'mhqpGkU1tUYKFrmtFDXEcBiMqzaZTbEPxX'
const SYNCED = { synced: true, lag: 0, mempool_ready: true }

function makeEncoder(tracker) {
  return {
    trackerProfile: 'default',
    maxUtxoTrackerLagBlocks: 2,
    connector: { nodeTierOk: true, assertNodeTier: async () => {} },
    utxoTrackerConnector: tracker
  }
}

function makeStatus(encoder, now = Date.now) {
  return createServeReadiness({
    encoder, readMaintenanceWindow: async () => null, now, trackerTtlMs: 0, log: () => {}
  })
}

describe('tracker HTTP 429 readiness agreement', function () {
  installAxiosHooks()

  it('keeps sync reads and builds fail closed while /status carries its bounded verdict', async function () {
    let clock = 1000
    let rateLimited = false
    const refusal = new Error('Too many requests')
    refusal.response = { status: 429 }
    axios.post = async () => {
      if (rateLimited) throw refusal
      return { data: { result: SYNCED } }
    }

    const tracker = makeTracker()
    const status = makeStatus(makeEncoder(tracker), () => clock)

    const ready = await status()
    assert.strictEqual(ready.tracker_synced, true)
    assert.strictEqual(ready.tracker_rate_limited, false)
    rateLimited = true

    await assert.rejects(() => tracker.getSyncStatus(), error => error === refusal)
    await assert.rejects(() => tracker.getUtxosFromAddress(ADDRESS), error => error === refusal)

    clock += 29999
    const refused = await status()
    assert.strictEqual(refused.tracker_reachable, false)
    assert.strictEqual(refused.tracker_synced, false)
    assert.strictEqual(refused.tracker_rate_limited, true)

    clock += 2
    rateLimited = false
    const recovered = await status()
    assert.strictEqual(recovered.tracker_reachable, true)
    assert.strictEqual(recovered.tracker_synced, true)
    assert.strictEqual(recovered.tracker_rate_limited, false)
  })

  it('does not label a non-429 tracker failure as rate-limited', async function () {
    const failure = new Error('Connection refused')
    failure.code = 'ECONNREFUSED'
    axios.post = async () => { throw failure }
    const tracker = makeTracker()
    const status = makeStatus(makeEncoder(tracker))
    const result = await status()
    assert.strictEqual(result.tracker_reachable, false)
    assert.strictEqual(result.tracker_synced, false)
    assert.strictEqual(result.tracker_rate_limited, false)
  })
})
