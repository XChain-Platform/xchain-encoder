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
const axios = require('axios')
const { app, encoder } = require('../../../src/api')

async function statusResponse () {
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
  })
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/status`)
    return { code: response.status, body: await response.json() }
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

const CONNECTOR_FIELDS = ['nodeTierOk', 'nodeTierMismatch', 'nodeGenesisMismatch', 'nodeTierWarned',
  '_chainNameCache', 'consensusNetwork', 'chainGenesisHash']

describe('GET /status cached node-tier recovery', function () {
  let originalPost
  let originalSyncStatus
  let savedFields

  beforeEach(function () {
    originalPost = axios.post
    originalSyncStatus = encoder.utxoTrackerConnector.getSyncStatus
    savedFields = {}
    for (const field of CONNECTOR_FIELDS) {
      savedFields[field] = Object.prototype.hasOwnProperty.call(encoder.connector, field)
        ? { own: true, value: encoder.connector[field] }
        : { own: false }
      delete encoder.connector[field]
    }
    encoder.connector.consensusNetwork = 'testnet'
    encoder.connector.chainGenesisHash = null
    encoder.utxoTrackerConnector.getSyncStatus = async () => ({ synced: true, lag: 0 })
  })

  afterEach(function () {
    axios.post = originalPost
    encoder.utxoTrackerConnector.getSyncStatus = originalSyncStatus
    for (const field of CONNECTOR_FIELDS) {
      delete encoder.connector[field]
      if (savedFields[field].own) encoder.connector[field] = savedFields[field].value
    }
  })

  it('recovers after a cached wrong-network answer changes to the configured tier', async function () {
    const chains = ['main', 'test']
    let calls = 0
    axios.post = async (url, data) => {
      assert.strictEqual(data.method, 'getblockchaininfo')
      return { data: { result: { chain: chains[calls++] } } }
    }

    const refused = await statusResponse()
    assert.strictEqual(refused.code, 503)
    assert.ok(refused.body.node_tier_mismatch)
    assert.strictEqual(encoder.connector._chainNameCache, undefined)

    const recovered = await statusResponse()
    assert.strictEqual(recovered.code, 200)
    assert.strictEqual(recovered.body.node_tier_mismatch, null)
    assert.strictEqual(recovered.body.node_tier_checked, true)
    assert.strictEqual(calls, 2)
  })
})
