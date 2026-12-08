// Copyright (c) 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const { createJsonRpcController } = require('../../../src/api/json_rpc_methods')
const { PRELAUNCH_SEED_SOURCES } = require('../../../src/common/prelaunch_seed_sources')
const { makeEncoder, getTestAddress, PUBKEY_BUF } = require('../../integration/helpers/utxoFactory')
const actions = require('../../integration/helpers/actionFactory')

const ENV = 'ENCODER_MAINNET_PRELAUNCH_OVERRIDE'
const BEFORE = 1798761599 * 1000
const SEED = PRELAUNCH_SEED_SOURCES['BTC:mainnet'][0]

let realNow, savedOverride

function spendingPsbt (source, network) {
  const previous = new bitcoin.Transaction()
  previous.addInput(Buffer.alloc(32, 0x11), 0)
  previous.addOutput(bitcoin.address.toOutputScript(source, network), 100000)
  const psbt = new bitcoin.Psbt({ network })
  psbt.addInput({ hash: previous.getId(), index: 0, nonWitnessUtxo: previous.toBuffer() })
  psbt.addOutput({ address: source, value: 90000 })
  return psbt
}

function setup (networkName, source) {
  const encoder = makeEncoder(networkName)
  encoder.createTransactionBy = async () => ({ psbt: spendingPsbt(source, encoder.network) })
  const controller = createJsonRpcController({ encoder, NETWORK: networkName })
  return { encoder, controller }
}

function params (networkName, pubkey = PUBKEY_BUF.toString('hex'), data = actions.makeSend().data) {
  return {
    pubkey,
    data,
    change: getTestAddress(networkName),
    unconfirmed: true,
    feePerKb: 5000
  }
}

function isPrelaunch (err) {
  assert.strictEqual(err.code, -32010)
  assert.strictEqual(err.data.reason, 'MAINNET_PRELAUNCH')
  return true
}

describe('mainnet prelaunch seed source admission', () => {
  beforeEach(() => {
    realNow = Date.now
    savedOverride = process.env[ENV]
    Date.now = () => BEFORE
    delete process.env[ENV]
  })

  afterEach(() => {
    Date.now = realNow
    if (savedOverride === undefined) delete process.env[ENV]
    else process.env[ENV] = savedOverride
  })

  it('returns a PSBT when selected input 0 is owned by the coin seed source', async () => {
    const { controller } = setup('bitcoin-mainnet', SEED)
    const result = await controller.create_tx(params('bitcoin-mainnet'))
    assert.match(result.psbt, /^[0-9a-f]+$/)
  })

  it('refuses an unlisted selected input even when params.pubkey is the listed address', async () => {
    const source = getTestAddress('bitcoin-mainnet')
    const { controller } = setup('bitcoin-mainnet', source)
    await assert.rejects(controller.create_tx(params('bitcoin-mainnet', SEED)), isPrelaunch)
  })

  it('refuses an address listed for another coin', async () => {
    const { encoder, controller } = setup('bitcoin-mainnet', SEED)
    encoder.networkKey = 'litecoin-mainnet'
    await assert.rejects(controller.create_tx(params('bitcoin-mainnet')), isPrelaunch)
  })

  it('still admits validator actions from an unlisted source', async () => {
    const source = getTestAddress('bitcoin-mainnet')
    const { controller } = setup('bitcoin-mainnet', source)
    const result = await controller.create_tx(params('bitcoin-mainnet', undefined, 'ANCHOR|0|x'))
    assert.match(result.psbt, /^[0-9a-f]+$/)
  })

  it('still admits the operator override from an unlisted source', async () => {
    const source = getTestAddress('bitcoin-mainnet')
    const { controller } = setup('bitcoin-mainnet', source)
    process.env[ENV] = '1'
    const result = await controller.create_tx(params('bitcoin-mainnet'))
    assert.match(result.psbt, /^[0-9a-f]+$/)
  })

  it('leaves testnet admission unchanged', async () => {
    const source = getTestAddress('bitcoin-testnet')
    const { controller } = setup('bitcoin-testnet', source)
    const result = await controller.create_tx(params('bitcoin-testnet'))
    assert.match(result.psbt, /^[0-9a-f]+$/)
  })
})
