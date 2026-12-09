// Copyright (c) 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

'use strict'

const assert = require('assert')
const { createJsonRpcController } = require('../../../../src/api/json_rpc_methods')
const { assertNodeTier } = require('../../../../src/build/blockchain_connector/node_queries')
const { makeEncoder, getTestAddress } = require('../../../integration/helpers/utxoFactory')
const actions = require('../../../integration/helpers/actionFactory')

const NETWORK = 'bitcoin-testnet'
const address = getTestAddress(NETWORK)

function params () {
  return { pubkey: address, data: actions.makeSend().data, change: address, unconfirmed: true, feePerKb: 5000 }
}

function controllerWithBuild (deadlineMs, tierCheck, entered) {
  const encoder = makeEncoder(NETWORK)
  encoder.createTxDeadlineMs = deadlineMs
  encoder.connector.assertNodeTier = tierCheck
  encoder.createTransactionBy = async (deadlineAt) => {
    entered.push(deadlineAt)
    return { psbt: { toHex: () => 'aa' } }
  }
  encoder.createTransaction = async () => { throw new Error('legacy build entry called') }
  return { encoder, controller: createJsonRpcController({ encoder, NETWORK }) }
}

function controllerWithHungChainName (deadlineMs, entered) {
  const setup = controllerWithBuild(deadlineMs, assertNodeTier, entered)
  setup.encoder.connector.consensusNetwork = 'testnet'
  setup.encoder.connector.chainName = () => new Promise(() => {})
  return setup.controller
}

async function expectDeadline (promise) {
  await assert.rejects(promise, err => {
    assert.strictEqual(err.code, -32010)
    assert.strictEqual(err.data.reason, 'BUILD_DEADLINE_EXCEEDED')
    assert.strictEqual(err.data.deadlineMs, 60)
    assert.strictEqual(err.data.claimedInputCount, 0)
    return true
  })
}

async function rejectsAfterDeadlineWithoutUnhandled () {
  const entered = []
  let rejectTier
  const tierCheck = () => new Promise((_, reject) => { rejectTier = reject })
  const { controller } = controllerWithBuild(40, tierCheck, entered)
  const unhandled = []
  const listener = reason => { unhandled.push(reason) }
  process.on('unhandledRejection', listener)
  try {
    await assert.rejects(controller.create_tx(params()), err => err.data.reason === 'BUILD_DEADLINE_EXCEEDED')
    rejectTier(new Error('late tier failure'))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepStrictEqual(unhandled, [])
    assert.deepStrictEqual(entered, [])
  } finally {
    process.removeListener('unhandledRejection', listener)
  }
}

describe('JSON-RPC create_tx node tier deadline', function () {
  this.timeout(1000)

  it('bounds a node tier query that never settles', async () => {
    const entered = []
    const controller = controllerWithHungChainName(60, entered)
    const startedAt = Date.now()
    await expectDeadline(controller.create_tx(params()))
    assert.ok(Date.now() - startedAt < 300)
    assert.deepStrictEqual(entered, [])
  })

  it('passes the entry deadline to the build after a slow tier check', async () => {
    const entered = []
    let clock = 1000
    const realNow = Date.now
    const tierCheck = () => new Promise(resolve => setTimeout(() => { clock += 30; resolve() }, 30))
    const { controller } = controllerWithBuild(60, tierCheck, entered)
    Date.now = () => clock
    try {
      await controller.create_tx(params())
    } finally {
      Date.now = realNow
    }
    assert.deepStrictEqual(entered, [1060])
  })

  it('handles a tier rejection that arrives after the deadline', async () => {
    await rejectsAfterDeadlineWithoutUnhandled()
  })

  it('builds normally after a fast tier pass', async () => {
    const entered = []
    const { controller } = controllerWithBuild(60, async () => {}, entered)
    const result = await controller.create_tx(params())
    assert.strictEqual(result.psbt, 'aa')
    assert.strictEqual(entered.length, 1)
  })
})
