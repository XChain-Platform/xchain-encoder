/*********************************************************************
 *
 * Copyright (c) 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 ********************************************************************/

'use strict'

// While cross-chain offers are closed on mainnet, create_tx refuses a new ORDER or SWAP
// between two chains before it contacts the node or reserves an input.

const assert = require('assert')
const { createJsonRpcController } = require('../../../../src/api/json_rpc_methods')
const { MAINNET_LAUNCH_TS, assertMainnetCrossChainOffersOpen } = require('../../../../src/common/config')
const { makeEncoder, getTestAddress } = require('../../../integration/helpers/utxoFactory')

const CHAINS = {
  'bitcoin-mainnet': ['BTC', 'LTC'],
  'litecoin-mainnet': ['LTC', 'DOGE'],
  'dogecoin-mainnet': ['DOGE', 'BTC']
}
const offer = (kind, give, get) => `${kind}|0|${give}|TEST|1||${get}|OTHER|1||addr|1900000000|||memo`

let built, nodeCalls, controller, address, realNow

function setup (network, clock = MAINNET_LAUNCH_TS * 1000) {
  const encoder = makeEncoder(network)
  built = nodeCalls = 0
  encoder.createTransactionBy = async () => { built++; return { psbt: { toHex: () => 'aa' } } }
  encoder.connector.assertNodeTier = async () => { nodeCalls++ }
  address = getTestAddress(network)
  controller = createJsonRpcController({ encoder, NETWORK: network })
  Date.now = () => clock
}

const send = (data) => controller.create_tx({
  pubkey: address,
  data,
  change: address,
  unconfirmed: true,
  feePerKb: 5000
})

const closed = (action) => (err) => {
  assert.strictEqual(err.code, -32010, err.message)
  assert.deepStrictEqual(err.data, { action, reason: 'MAINNET_CROSS_CHAIN_OFFERS_CLOSED' })
  assert.strictEqual(err.message, 'Orders and swaps between two chains are not open on mainnet yet')
  return true
}

describe('mainnet cross-chain offers closed: create_tx', () => {
  beforeEach(() => { realNow = Date.now })
  afterEach(() => { Date.now = realNow })

  for (const [network, coins] of Object.entries(CHAINS)) {
    it(`refuses only new cross-chain offers on ${network}, before node or build work`, async () => {
      const [here, there] = coins
      setup(network)
      for (const kind of ['ORDER', 'SWAP']) {
        await assert.rejects(send(offer(kind, here, there)), closed(kind))
      }
      assert.deepStrictEqual([built, nodeCalls], [0, 0])

      const allowed = [
        offer('ORDER', here, here),
        offer('SWAP', ` ${here.toLowerCase()} `, here),
        'ORDER|1|5|memo',
        'SWAP|1|5|memo',
        'ORDER|2|5|1900000000|||memo',
        `XBRIDGE|0|${there}|addr|1|memo`,
        `XBRIDGE|3|TEST|${there}|addr|1|memo`
      ]
      for (const data of allowed) await send(data)
      assert.strictEqual(built, allowed.length)
    })
  }

  it('refuses cross-chain offers anywhere in a batch but not text quoted by another action', async () => {
    setup('bitcoin-mainnet')
    await assert.rejects(
      send('BATCH|0|' + offer('ORDER', 'BTC', 'LTC') + ';SEND|0|TEST|1|addr'),
      closed('ORDER'))
    await assert.rejects(
      send('BATCH|0|SEND|0|TEST|1|addr;' + offer('SWAP', 'BTC', 'DOGE')),
      closed('SWAP'))
    assert.deepStrictEqual([built, nodeCalls], [0, 0])
    await send('BROADCAST|0|note;' + offer('ORDER', 'BTC', 'LTC'))
    assert.strictEqual(built, 1)
  })

  it('keeps testnet open and opens mainnet at the configured time', async () => {
    const guard = (data, seconds) => assertMainnetCrossChainOffersOpen(
      { consensusNetwork: 'mainnet' }, { data }, () => seconds * 1000)
    const order = offer('ORDER', 'BTC', 'LTC')
    const swap = Buffer.from(offer('SWAP', 'BTC', 'DOGE'))
    for (const data of [order, swap]) {
      assert.throws(() => guard(data, 9999999998), { xchainCode: 'MAINNET_CROSS_CHAIN_OFFERS_CLOSED' })
      assert.doesNotThrow(() => guard(data, 9999999999))
    }

    setup('bitcoin-testnet')
    await send(order)
    await send(swap.toString('utf8'))
    assert.strictEqual(built, 2)
  })
})
