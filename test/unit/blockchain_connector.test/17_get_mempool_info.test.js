// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const assert = require('assert')
const axios = require('axios')
const BlockchainConnector = require('../../../src/build/blockchain_connector')

describe('BlockchainConnector.getMempoolInfo()', () => {
  let originalPost
  beforeEach(() => { originalPost = axios.post })
  afterEach(() => { axios.post = originalPost })
  const connector = () => new BlockchainConnector('127.0.0.1', 22555, 'rpcuser', 'rpcpass')

  it('sends getmempoolinfo with the credentials and a timeout, and returns the result', async () => {
    let sent
    axios.post = async (url, data, options) => { sent = { data, options }; return { data: { result: { bytes: 18146, mempoolminfee: 0 } } } }
    assert.deepStrictEqual(await connector().getMempoolInfo(), { bytes: 18146, mempoolminfee: 0 })
    assert.strictEqual(sent.data.method, 'getmempoolinfo')
    assert.deepStrictEqual(sent.options.auth, { username: 'rpcuser', password: 'rpcpass' })
    assert.ok(sent.options.timeout > 0)
  })

  it('keeps the node reason when the answer has no result', async () => {
    axios.post = async () => ({ data: { result: null, error: { code: -28, message: 'Loading block index...' } } })
    await assert.rejects(connector().getMempoolInfo(), /-28: Loading block index/)
  })

  it('types a node that did not answer', async () => {
    axios.post = async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) }
    await assert.rejects(connector().getMempoolInfo(), err => err.xchainCode === 'NODE_UNREACHABLE')
  })
})

describe('BlockchainConnector mainnet fee failure', () => {
  let originalPost
  beforeEach(() => { originalPost = axios.post })
  afterEach(() => { axios.post = originalPost })

  // Resolves the flag a quote reads to tell "no estimate" from any other failure.
  async function flagFor (answer) {
    axios.post = async (url, data) => data.method === 'getblockchaininfo' ? { data: { result: { chain: 'main' } } } : answer()
    try { await new BlockchainConnector('127.0.0.1', 8332, 'u', 'p').getFeePerKilobyte(6) } catch (err) { return err.noFeeEstimate === true }
    throw new Error('expected a failure')
  }

  it('marks an answer without a rate as no estimate', async () => {
    assert.strictEqual(await flagFor(() => ({ data: { result: { feerate: -1, blocks: 25 } } })), true)
    assert.strictEqual(await flagFor(() => ({ data: { result: { errors: ['Insufficient data or no feerate found'], blocks: 2 } } })), true)
  })

  it('does not mark an error body or a refused request', async () => {
    assert.strictEqual(await flagFor(() => ({ data: { result: null, error: { code: -28, message: 'Loading block index...' } } })), false)
    assert.strictEqual(await flagFor(() => { throw Object.assign(new Error('Request failed with status code 503'), { response: { status: 503, data: 'Work queue depth exceeded' } }) }), false)
  })
})
