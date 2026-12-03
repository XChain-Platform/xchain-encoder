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
 * REG-08: API Contract Regression
 *
 * Tests the validator → encoder flow without starting an HTTP server.
 * Verifies parameter marshalling from validateAll() through createTransaction(),
 * error classification (validation vs encoder errors), and PSBT serialization.
 */

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { validateAll } = require('../../src/common/validator')
const {
  TXID_A,
  makeUtxo,
  makeEncoder,
  getTestAddress,
  attachPrevTxs
} = require('../integration/helpers/utxoFactory')
const actions = require('../integration/helpers/actionFactory')
const { createJsonRpcController } = require('../../src/api/json_rpc_methods')
const UtxoTracker = require('../../src/build/utxo_tracker')

const NETWORK = 'dogecoin-regtest'

describe('REG-08: api.js comment contract', function () {
  const apiSource = fs.readFileSync(path.join(__dirname, '../../src/api.js'), 'utf8')

  it('keeps consecutive line-comment blocks to three lines', function () {
    const oversized = []
    let start = null
    let length = 0

    apiSource.split('\n').forEach((line, index) => {
      if (/^\s*\/\//.test(line)) {
        if (start === null) start = index + 1
        length += 1
      } else {
        if (length > 3) oversized.push(`${start}-${start + length - 1}`)
        start = null
        length = 0
      }
    })
    if (length > 3) oversized.push(`${start}-${start + length - 1}`)

    assert.deepStrictEqual(oversized, [])
  })

  it('changes no executable source line in the comment rewrite', function () {
    const nonCommentLines = apiSource.split('\n')
      .filter(line => !/^\s*\/\//.test(line))
      .join('\n')
    const digest = crypto.createHash('sha256').update(nonCommentLines).digest('hex')

    assert.strictEqual(digest, '8276d1875030cd09b2fcd4c6c97f62505e2f972b4c51474dcc878b72e7f52bf6')
  })
})

/**
 * Simulate the api.js create_tx handler flow:
 * 1. validateAll(rawParams): may throw ParamTypeError/ParamRangeError (→ -32602)
 * 2. encoder.createTransaction(validated): may throw ParamTypeError/ParamRangeError
 *    (→ -32602), an operational error (→ -32010) or anything else (→ -32603)
 * 3. return { psbt: psbt.toHex(), encoding }
 */
async function simulateCreateTx (rawParams, encoder) {
  const validated = validateAll(rawParams)
  const result = await encoder.createTransaction(
    validated.utxos,
    validated.pubkey,
    validated.customOutputs,
    validated.data,
    validated.rawData,
    validated.fee,
    validated.rbf,
    validated.encoding,
    validated.change,
    validated.p2shHash,
    validated.p2shHex,
    validated.compressedPubKey,
    validated.unconfirmed,
    validated.feePerKb,
    validated.dust
  )
  return {
    psbt: result.psbt.toHex(),
    encoding: result.encoding
  }
}

describe('REG-08: API Contract Regression', function () {

  describe('REG-08.1: validateAll → createTransaction parameter mapping', function () {
    it('valid params flow through without error', async function () {
      const encoder = makeEncoder(NETWORK)
      const address = getTestAddress(NETWORK)
      const action = actions.makeSend()

      const result = await simulateCreateTx({
        data: action.data,
        pubkey: address,
        utxos: [makeUtxo(NETWORK, TXID_A, 0, 100000000)],
        fee: '10000',
        change: address,
        feePerKb: 0.00001
      }, encoder)

      assert.ok(result.psbt, 'should return psbt hex')
      assert.ok(result.encoding, 'should return encoding')
    })

    it('utxos passed as array are forwarded correctly', async function () {
      const encoder = makeEncoder(NETWORK)
      const address = getTestAddress(NETWORK)
      const action = actions.makeSend()
      const utxos = [
        makeUtxo(NETWORK, TXID_A, 0, 50000000),
        makeUtxo(NETWORK, TXID_A, 1, 50000000)
      ]
      attachPrevTxs(encoder, utxos, NETWORK)

      const result = await simulateCreateTx({
        data: action.data,
        pubkey: address,
        utxos,
        fee: '10000',
        change: address,
        feePerKb: 0.00001
      }, encoder)

      assert.ok(result.psbt)
    })
  })
})

describe('REG-08: API Contract Regression', function () {
  describe('REG-08.5: get_utxos result-cap refusal', function () {
    const address = getTestAddress(NETWORK)

    function controllerWithTracker (getUtxosFromAddress) {
      return createJsonRpcController({
        NETWORK,
        encoder: { utxoTrackerConnector: { getUtxosFromAddress } }
      })
    }

    it('returns a complete in-cap result unchanged', async function () {
      const expected = { utxos: [{ txid: TXID_A, vout: 0 }] }
      const controller = controllerWithTracker(async () => expected)

      assert.strictEqual(await controller.get_utxos({ address }), expected)
    })

    it('surfaces an oversized set as -32010 and never as an empty result', async function () {
      const trackerError = Object.assign(
        new Error('Address holds more than 10000 UTXOs; refusing to return a partial set'),
        { code: 'UTXO_SET_TOO_LARGE', utxoCap: 10000 }
      )
      const controller = controllerWithTracker(async () => { throw trackerError })

      await assert.rejects(
        () => controller.get_utxos({ address }),
        err => {
          assert.strictEqual(err.code, -32010)
          assert.strictEqual(err.data.reason, 'UTXO_SET_TOO_LARGE')
          assert.strictEqual(err.data.limit, 10000)
          assert.match(err.message, /more than 10000 UTXOs/)
          return true
        }
      )
    })

    it('wires application configuration into the public tracker connector', function () {
      const tracker = new UtxoTracker('127.0.0.1', 18420)

      createJsonRpcController({
        NETWORK,
        encoder: { utxoTrackerConnector: tracker },
        configuration: { UTXO_TRACKER_MAX_ADDRESS_UTXOS: '37' }
      })

      assert.strictEqual(tracker.maxAddressUtxos, 37)
    })

  })
})

describe('REG-08: get_utxos application configuration', function () {
  it('wires the public application environment into its existing connector', function () {
    const key = 'UTXO_TRACKER_MAX_ADDRESS_UTXOS'
    const previous = process.env[key]
    const tracker = new UtxoTracker('127.0.0.1', 18420)
    process.env[key] = '41'

    try {
      createJsonRpcController({ NETWORK, encoder: { utxoTrackerConnector: tracker } })
      assert.strictEqual(tracker.maxAddressUtxos, 41)
    } finally {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
  })
})

describe('REG-08: API Contract Regression', function () {
  describe('REG-08.1: validateAll → createTransaction parameter mapping', function () {
    it('fee=null flows through as null (auto-fee mode)', async function () {
      const encoder = makeEncoder(NETWORK)
      const address = getTestAddress(NETWORK)
      const action = actions.makeSend()

      const result = await simulateCreateTx({
        data: action.data,
        pubkey: address,
        utxos: [makeUtxo(NETWORK, TXID_A, 0, 100000000)],
        fee: null,
        change: address,
        feePerKb: null
      }, encoder)

      assert.ok(result.psbt)
    })

    it('feePerKb bypasses RPC call', async function () {
      const encoder = makeEncoder(NETWORK)
      encoder.connector.getFeePerKilobyte = async () => {
        throw new Error('should not call RPC')
      }
      const address = getTestAddress(NETWORK)
      const action = actions.makeSend()

      const result = await simulateCreateTx({
        data: action.data,
        pubkey: address,
        utxos: [makeUtxo(NETWORK, TXID_A, 0, 100000000)],
        change: address,
        feePerKb: 2000
      }, encoder)

      assert.ok(result.psbt)
    })
  })
})

describe('REG-08: API Contract Regression', function () {
  describe('REG-08.2: Validation errors (code -32602 pattern)', function () {
    it('invalid encoding value produces TypeError', function () {
      assert.throws(
        () => validateAll({ data: 'SEND|0|X|1|addr', encoding: 'INVALID' }),
        { name: 'TypeError' }
      )
    })

    it('negative fee produces RangeError', function () {
      assert.throws(
        () => validateAll({ data: 'SEND|0|X|1|addr', fee: -1 }),
        { name: 'RangeError' }
      )
    })

    it('null params produces TypeError', function () {
      assert.throws(
        () => validateAll(null),
        { name: 'TypeError' }
      )
    })

    it('data > 65536 bytes produces RangeError', function () {
      assert.throws(
        () => validateAll({ data: 'x'.repeat(65537) }),
        { name: 'RangeError' }
      )
    })
  })
})

describe('REG-08: API Contract Regression', function () {
  describe('REG-08.3: Encoder errors (code -32603 pattern)', function () {
    it('no UTXOs error is a plain Error', async function () {
      const encoder = makeEncoder(NETWORK)
      encoder.utxoTrackerConnector.getUtxosFromAddress = async () => ({ utxos: [] })
      const address = getTestAddress(NETWORK)

      const validated = validateAll({
        data: 'SEND|0|X|1|addr',
        pubkey: address,
        change: address,
        feePerKb: 0.00001
      })

      await assert.rejects(
        () => encoder.createTransaction(
          validated.utxos, validated.pubkey, validated.customOutputs,
          validated.data, validated.rawData, validated.fee, validated.rbf,
          validated.encoding, validated.change, validated.p2shHash, validated.p2shHex,
          validated.compressedPubKey, validated.unconfirmed, validated.feePerKb, validated.dust
        ),
        (err) => {
          assert.ok(err instanceof Error)
          assert.ok(err.message.includes('no utxos'))
          return true
        }
      )
    })
  })
})

describe('REG-08: API Contract Regression', function () {
  describe('REG-08.4: PSBT serialization', function () {
    it('result.psbt hex is non-empty and valid hex', async function () {
      const encoder = makeEncoder(NETWORK)
      const address = getTestAddress(NETWORK)
      const action = actions.makeSend()

      const result = await simulateCreateTx({
        data: action.data,
        pubkey: address,
        utxos: [makeUtxo(NETWORK, TXID_A, 0, 100000000)],
        fee: '10000',
        change: address,
        feePerKb: 0.00001
      }, encoder)

      assert.ok(result.psbt.length > 0)
      assert.ok(/^[0-9a-f]+$/i.test(result.psbt))
    })

    it('psbt hex can be parsed back by Psbt.fromHex()', async function () {
      const encoder = makeEncoder(NETWORK)
      const address = getTestAddress(NETWORK)
      const action = actions.makeSend()

      const result = await simulateCreateTx({
        data: action.data,
        pubkey: address,
        utxos: [makeUtxo(NETWORK, TXID_A, 0, 100000000)],
        fee: '10000',
        change: address,
        feePerKb: 0.00001
      }, encoder)

      const parsed = bitcoin.Psbt.fromHex(result.psbt, {
        network: bitcoin.networks.regtest
      })
      assert.ok(parsed, 'should parse without error')
      assert.ok(parsed.txInputs.length > 0, 'parsed PSBT should have inputs')
    })
  })
})

describe('REG-08: API Contract Regression', function () {
  describe('REG-08.4: PSBT serialization', function () {
    it('encoding is one of the four valid encoding strings', async function () {
      const encoder = makeEncoder(NETWORK)
      const address = getTestAddress(NETWORK)
      const action = actions.makeSend()

      const result = await simulateCreateTx({
        data: action.data,
        pubkey: address,
        utxos: [makeUtxo(NETWORK, TXID_A, 0, 100000000)],
        fee: '10000',
        change: address,
        feePerKb: 0.00001
      }, encoder)

      const validEncodings = ['OP_RETURN', 'P2SH', 'MULTISIGN', 'P2WSH']
      assert.ok(validEncodings.includes(result.encoding),
        `encoding "${result.encoding}" should be one of ${validEncodings}`)
    })
  })
})
