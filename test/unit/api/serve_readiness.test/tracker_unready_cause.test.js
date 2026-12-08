'use strict'

/*********************************************************************
 *
 * Copyright © 2025–2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC – https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************
 * Encoder tracker readiness cause contract.
 ********************************************************************/

const assert = require('assert')
const { createServeReadiness } = require('../../../../src/api/serve_readiness')
if (!process.env.NETWORK) process.env.NETWORK = 'bitcoin-regtest'
const { app, encoder } = require('../../../../src/api')

const TRACKER_UNREADY_CAUSES = [
    'none', 'unreachable', 'rate_limited', 'halted', 'behind_lag',
    'ahead_of_node', 'not_synced', 'mempool_not_ready', 'sync_signal_missing'
]

function causeProbe({ status, error, profile = 'default' }) {
    const probeEncoder = {
        trackerProfile: profile,
        maxUtxoTrackerLagBlocks: 2,
        connector: { nodeTierOk: true },
        utxoTrackerConnector: {
            getSyncStatus: async () => {
                if (error) throw error
                return status
            }
        }
    }
    return createServeReadiness({
        encoder: probeEncoder,
        readMaintenanceWindow: async () => null,
        trackerTtlMs: 0,
        log: () => {}
    })
}

function stubSync(status) {
    const original = encoder.utxoTrackerConnector.getSyncStatus
    encoder.utxoTrackerConnector.getSyncStatus = async () => status
    return () => { encoder.utxoTrackerConnector.getSyncStatus = original }
}

async function statusResponse() {
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
    })
    try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/status`)
        return { code: response.status, body: await response.json() }
    } finally {
        await new Promise(resolve => server.close(resolve))
    }
}

describe('health() publishes one closed tracker unready cause @regression', function () {
    const unreachable = new Error('connection refused')
    const rateLimited = new Error('too many requests')
    rateLimited.response = { status: 429 }
    const cases = [
        { name: 'healthy', status: { synced: true, lag: 0, mempool_ready: true }, cause: 'none', reachable: true, synced: true, healthy: true },
        { name: 'unreachable', error: unreachable, cause: 'unreachable', reachable: false, synced: false, healthy: false },
        { name: 'rate limited', error: rateLimited, cause: 'rate_limited', reachable: false, synced: false, healthy: false },
        { name: 'halted', status: { synced: false, lag: 3, halted: true, mempool_ready: false, halt_reason: 'tracker-authored private text' }, cause: 'halted', reachable: true, synced: false, healthy: false },
        { name: 'behind by lag', status: { synced: true, lag: 3, mempool_ready: false }, cause: 'behind_lag', reachable: true, synced: false, healthy: false },
        { name: 'ahead of node', status: { synced: true, lag: -1 }, cause: 'ahead_of_node', reachable: true, synced: false, healthy: false },
        { name: 'not synced', status: { synced: false, lag: 0, mempool_ready: false }, cause: 'not_synced', reachable: true, synced: false, healthy: false },
        { name: 'mempool not ready', status: { synced: true, lag: 0, mempool_ready: false }, cause: 'mempool_not_ready', reachable: true, synced: false, healthy: false },
        { name: 'remote sync signal missing', profile: 'remote', status: { synced: true, lag: null }, cause: 'sync_signal_missing', reachable: true, synced: false, healthy: false }
    ]

    for (const testCase of cases) {
        it(`reports ${testCase.cause} for ${testCase.name}`, async function () {
            const health = await causeProbe(testCase)()
            const healthy = health.tracker_reachable && health.tracker_synced && !health.node_tier_mismatch
            assert.strictEqual(health.tracker_unready_cause, testCase.cause)
            assert.strictEqual(health.tracker_reachable, testCase.reachable)
            assert.strictEqual(health.tracker_synced, testCase.synced)
            assert.strictEqual(healthy, testCase.healthy)
            assert.ok(TRACKER_UNREADY_CAUSES.includes(health.tracker_unready_cause))
            assert.notStrictEqual(health.tracker_unready_cause, testCase.status?.halt_reason)
        })
    }

    it('keeps lag exactly at the ceiling ready', async function () {
        const health = await causeProbe({ status: { synced: true, lag: 2 } })()
        assert.strictEqual(health.tracker_unready_cause, 'none')
        assert.strictEqual(health.tracker_synced, true)
    })
})

describe('GET /status publishes tracker_unready_cause @regression', function () {
    it('includes the cause in a 200 response', async function () {
        const restore = stubSync({ synced: true, lag: 0 })
        try {
            const response = await statusResponse()
            assert.strictEqual(response.code, 200)
            assert.strictEqual(response.body.tracker_unready_cause, 'none')
        } finally { restore() }
    })

    it('includes the cause in a 503 response', async function () {
        const restore = stubSync({ synced: false, lag: 0 })
        try {
            const response = await statusResponse()
            assert.strictEqual(response.code, 503)
            assert.strictEqual(response.body.tracker_unready_cause, 'not_synced')
        } finally { restore() }
    })
})
