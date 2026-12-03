// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

const assert = require('assert')
const bitcoin = require('bitcoinjs-lib')
const ecc = require('tiny-secp256k1')
const { ECPairFactory } = require('ecpair')
const {
  makeEncoder, makeUtxo, getTestAddress, TXID_A, TXID_B
} = require('../integration/helpers/utxoFactory')
const { runWithRequestResources } = require('../../src/server/request_resources')

const NETWORK = 'bitcoin-regtest'
const ADDRESS = getTestAddress(NETWORK)
const ECPair = ECPairFactory(ecc)
const CANCEL_KEY = ECPair.fromPrivateKey(Buffer.alloc(32, 7))

bitcoin.initEccLib(ecc)

function buildExact (encoder, scope, txid = TXID_A) {
  const utxos = [makeUtxo(NETWORK, txid, 0, 100000000)]
  return runWithRequestResources({ reservationScope: scope }, () => encoder.createTransaction(
    utxos, ADDRESS, null, 'MINT|0|XCHAIN|10000', null, 10000, false, null, ADDRESS,
    null, null, null, true, 0.00001, null, null, false, null, { exactInputs: true }
  ))
}

function cancelRecord (encoder) {
  return {
    commitTxid: TXID_A,
    commitVout: 0,
    commitValue: 100000,
    internalPubkey: Buffer.from(CANCEL_KEY.publicKey).toString('hex'),
    tapleafHash: 'c'.repeat(64),
    destination: bitcoin.payments.p2wpkh({
      pubkey: Buffer.from(CANCEL_KEY.publicKey), network: encoder.network
    }).address
  }
}

async function buildFromPublicOutpointAcrossClients () {
  const encoder = makeEncoder(NETWORK)
  const first = await buildExact(encoder, 'ip:client-a')
  const second = await buildExact(encoder, 'ip:client-b')

  assert.ok(first.psbt)
  assert.ok(second.psbt)
  await assert.rejects(
    buildExact(encoder, 'ip:client-a'),
    (err) => err.operational === true && err.xchainCode === 'INPUT_RESERVED'
  )
}

async function releaseScopedClaimByTicket () {
  const encoder = makeEncoder(NETWORK)
  const first = await buildExact(encoder, 'ip:client-a')
  const second = await buildExact(encoder, 'ip:client-b')

  assert.deepStrictEqual(encoder.releaseReservation(second.reservation.id).released, [TXID_A + ':0'])
  assert.strictEqual(encoder.isOutpointReserved(TXID_A + ':0', Date.now(), 'ip:client-a'), true)
  assert.strictEqual(encoder.isOutpointReserved(TXID_A + ':0', Date.now(), 'ip:client-b'), false)
  assert.ok(first.reservation)
}

async function enforcePerClientReservationCap () {
  const previous = process.env.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE
  process.env.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE = '1'
  try {
    const encoder = makeEncoder(NETWORK)
    await buildExact(encoder, 'ip:client-a', TXID_A)
    await assert.rejects(
      buildExact(encoder, 'ip:client-a', TXID_B),
      (err) => err.operational === true && err.xchainCode === 'RESERVATION_LIMIT'
    )
    const other = await buildExact(encoder, 'ip:client-b', TXID_B)
    assert.ok(other.psbt)
  } finally {
    if (previous === undefined) delete process.env.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE
    else process.env.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE = previous
  }
}

async function isolateEnvelopeCancelClaim () {
  const encoder = makeEncoder(NETWORK)
  encoder.connector.getNetworkInfo = async () => ({ relayfee: 0.00001 })
  encoder.connector.getFeePerKilobyte = async () => 0.00001
  const cancel = await runWithRequestResources(
    { reservationScope: 'ip:client-a' },
    () => encoder.createEnvelopeCancelTransaction(cancelRecord(encoder))
  )
  const other = await buildExact(encoder, 'ip:client-b')
  assert.ok(cancel.psbt)
  assert.ok(other.psbt)
}

async function bypassFullGlobalReservationMap () {
  const previous = process.env.ENCODER_MAX_RESERVATIONS
  process.env.ENCODER_MAX_RESERVATIONS = '1'
  try {
    const encoder = makeEncoder(NETWORK)
    await buildExact(encoder, 'ip:client-a', TXID_A)
    const result = await buildExact(encoder, 'ip:client-b', TXID_B)
    assert.ok(result.warnings.some(w => w.code === 'RESERVATION_CAPACITY_BYPASSED'))
    assert.strictEqual(result.reservation, undefined)
    assert.strictEqual(encoder.outpointReservations.size, 1)
  } finally {
    if (previous === undefined) delete process.env.ENCODER_MAX_RESERVATIONS
    else process.env.ENCODER_MAX_RESERVATIONS = previous
  }
}

describe('reservation scope isolation @security', function () {
  it('lets another client build from the same public outpoint while preserving same-client blocking', buildFromPublicOutpointAcrossClients)
  it('releases only the scoped claim named by a ticket', releaseScopedClaimByTicket)
  it('refuses one client past its live reservation cap without affecting another client', enforcePerClientReservationCap)
  it('keeps an envelope-cancel claim private to the client that built it', isolateEnvelopeCancelClaim)
  it('fails open with a warning when the global reservation map is full', bypassFullGlobalReservationMap)
})
