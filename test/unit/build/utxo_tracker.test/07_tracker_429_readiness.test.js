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
    const encoder = {
      trackerProfile: 'default',
      maxUtxoTrackerLagBlocks: 2,
      connector: { nodeTierOk: true, assertNodeTier: async () => {} },
      utxoTrackerConnector: tracker
    }
    const status = createServeReadiness({
      encoder,
      readMaintenanceWindow: async () => null,
      now: () => clock,
      trackerTtlMs: 0,
      log: () => {}
    })

    assert.strictEqual((await status()).tracker_synced, true)
    rateLimited = true

    await assert.rejects(() => tracker.getSyncStatus(), error => error === refusal)
    await assert.rejects(() => tracker.getUtxosFromAddress(ADDRESS), error => error === refusal)

    clock += 29999
    const carried = await status()
    assert.strictEqual(carried.tracker_reachable, true)
    assert.strictEqual(carried.tracker_synced, true)

    clock += 2
    const expired = await status()
    assert.strictEqual(expired.tracker_reachable, false)
    assert.strictEqual(expired.tracker_synced, false)
  })
})
