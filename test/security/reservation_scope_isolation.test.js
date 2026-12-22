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
  makeEncoder, makeUtxo, makeTrackerEnvelope, getTestAddress, TXID_A, TXID_B
} = require('../integration/helpers/utxoFactory')
const { runWithRequestResources } = require('../../src/server/request_resources')

const NETWORK = 'bitcoin-regtest'
const ADDRESS = getTestAddress(NETWORK)
const ECPair = ECPairFactory(ecc)
const CANCEL_KEY = ECPair.fromPrivateKey(Buffer.alloc(32, 7))

bitcoin.initEccLib(ecc)

function buildExact (encoder, scope, txid = TXID_A, attachPrevTx = false) {
  const utxos = [makeUtxo(NETWORK, txid, 0, 100000000)]
  return runWithRequestResources({ reservationScope: scope }, () => encoder.createTransaction(
    utxos, ADDRESS, null, 'MINT|0|XCHAIN|10000', null, 10000, false, null, ADDRESS,
    null, null, null, true, 0.00001, null, null, attachPrevTx, null, { exactInputs: true }
  ))
}

function buildTracked (encoder, scope) {
  return runWithRequestResources({ reservationScope: scope }, () => encoder.createTransaction(
    null, ADDRESS, null, 'MINT|0|XCHAIN|10000', null, 10000, false, null, ADDRESS,
    null, null, null, true, 0.00001, null, null, false, null, {}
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
    await assert.rejects(
      buildExact(encoder, 'ip:client-b', TXID_B),
      (err) => err.operational === true && err.xchainCode === 'RESERVATION_LIMIT' &&
        err.details.limit === 'global' && err.details.maximum === 1
    )
    assert.strictEqual(encoder.outpointReservations.size, 1)
  } finally {
    if (previous === undefined) delete process.env.ENCODER_MAX_RESERVATIONS
    else process.env.ENCODER_MAX_RESERVATIONS = previous
  }
}

async function enforceSmallerUnverifiedShare () {
  const previousGlobal = process.env.ENCODER_MAX_RESERVATIONS
  const previousScope = process.env.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE
  process.env.ENCODER_MAX_RESERVATIONS = '400'
  process.env.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE = '100'
  try {
    const encoder = makeEncoder(NETWORK)
    const unverified = await buildExact(encoder, 'ip:unverified', TXID_A)
    await assert.rejects(
      buildExact(encoder, 'ip:unverified', TXID_B),
      (err) => err.xchainCode === 'RESERVATION_LIMIT' &&
        err.details.limit === 'unverified_client_share' && err.details.maximum === 1
    )
    encoder.releaseReservation(unverified.reservation.id)
    await buildExact(encoder, 'ip:unverified', TXID_B)
    await buildExact(encoder, 'ip:attached', TXID_A, true)
    await assert.rejects(
      buildExact(encoder, 'ip:attached', TXID_B, true),
      (err) => err.xchainCode === 'RESERVATION_LIMIT' &&
        err.details.limit === 'unverified_client_share' && err.details.maximum === 1
    )
  } finally {
    if (previousGlobal === undefined) delete process.env.ENCODER_MAX_RESERVATIONS
    else process.env.ENCODER_MAX_RESERVATIONS = previousGlobal
    if (previousScope === undefined) delete process.env.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE
    else process.env.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE = previousScope
  }
}

async function enforceBoundedClientShareWithoutEviction () {
  const previousGlobal = process.env.ENCODER_MAX_RESERVATIONS
  const previousScope = process.env.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE
  process.env.ENCODER_MAX_RESERVATIONS = '80'
  process.env.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE = '80'
  try {
    const encoder = makeEncoder(NETWORK)
    const txids = [TXID_A, TXID_B, 'c'.repeat(64)]
    encoder.utxoTrackerConnector.getUtxosFromAddress = async () =>
      makeTrackerEnvelope([makeUtxo(NETWORK, txids.shift(), 0, 100000000)])
    await buildTracked(encoder, 'ip:client-a')
    await buildTracked(encoder, 'ip:client-a')
    const heldBefore = new Map(encoder.outpointReservations)
    await assert.rejects(
      buildTracked(encoder, 'ip:client-a'),
      (err) => err.xchainCode === 'RESERVATION_LIMIT' &&
        err.details.limit === 'client_share' && err.details.maximum === 2
    )
    assert.deepStrictEqual(encoder.outpointReservations, heldBefore)
  } finally {
    if (previousGlobal === undefined) delete process.env.ENCODER_MAX_RESERVATIONS
    else process.env.ENCODER_MAX_RESERVATIONS = previousGlobal
    if (previousScope === undefined) delete process.env.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE
    else process.env.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE = previousScope
  }
}

async function keepNodeLookupInUnverifiedShare () {
  const previousGlobal = process.env.ENCODER_MAX_RESERVATIONS
  process.env.ENCODER_MAX_RESERVATIONS = '400'
  try {
    const encoder = makeEncoder(NETWORK)
    const originalLookup = encoder.connector.getTransactionHex
    let continueLookup
    let reportLookupStarted
    const lookupStarted = new Promise(resolve => { reportLookupStarted = resolve })
    encoder.connector.getTransactionHex = async (txid) => {
      reportLookupStarted()
      await new Promise(resolve => { continueLookup = resolve })
      return originalLookup(txid)
    }
    const pending = buildExact(encoder, 'ip:pending', TXID_A, true)
    await lookupStarted
    await assert.rejects(
      buildExact(encoder, 'ip:pending', TXID_B),
      (err) => err.details.limit === 'unverified_client_share'
    )
    continueLookup()
    await pending
    await assert.rejects(
      buildExact(encoder, 'ip:pending', TXID_B),
      (err) => err.details.limit === 'unverified_client_share'
    )
  } finally {
    if (previousGlobal === undefined) delete process.env.ENCODER_MAX_RESERVATIONS
    else process.env.ENCODER_MAX_RESERVATIONS = previousGlobal
  }
}

// Builds fresh caller-supplied outpoints for one scope until the encoder refuses
// it, so the scope holds as much of the table as the encoder will give it.
async function fillScopeGreedily (encoder, scope, index, attachPrevTx) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const txid = (index * 1000 + attempt + 1).toString(16).padStart(64, '0')
    try {
      await buildExact(encoder, scope, txid, attachPrevTx)
    } catch (err) {
      if (err.xchainCode !== 'RESERVATION_LIMIT') throw err
      return err.details.limit
    }
  }
  return null
}

async function resistGreedyScopeFill (attachPrevTx) {
  const previousGlobal = process.env.ENCODER_MAX_RESERVATIONS
  process.env.ENCODER_MAX_RESERVATIONS = '400'
  try {
    const encoder = makeEncoder(NETWORK)
    const stops = []
    for (let index = 0; index < 40; index++) {
      stops.push(await fillScopeGreedily(encoder, `ip:attacker-${index}`, index, attachPrevTx))
    }
    assert.deepStrictEqual(new Set(stops), new Set(['unverified_client_share']))
    assert.strictEqual(encoder.outpointReservations.size, 40)
    const victim = await buildExact(encoder, 'ip:victim', 'f'.repeat(64), attachPrevTx)
    assert.ok(victim.psbt)
    assert.strictEqual(encoder.outpointReservations.size, 41)
  } finally {
    if (previousGlobal === undefined) delete process.env.ENCODER_MAX_RESERVATIONS
    else process.env.ENCODER_MAX_RESERVATIONS = previousGlobal
  }
}

function resistAttachedParentScopeFill () {
  return resistGreedyScopeFill(true)
}

function resistCallerSuppliedScopeFill () {
  return resistGreedyScopeFill(false)
}

describe('reservation scope isolation @security', function () {
  it('lets another client build from the same public outpoint while preserving same-client blocking', buildFromPublicOutpointAcrossClients)
  it('releases only the scoped claim named by a ticket', releaseScopedClaimByTicket)
  it('refuses one client past its live reservation cap without affecting another client', enforcePerClientReservationCap)
  it('keeps an envelope-cancel claim private to the client that built it', isolateEnvelopeCancelClaim)
  it('fails open with a warning when the global reservation map is full', bypassFullGlobalReservationMap)
  it('gives caller-supplied inputs a smaller reservation share', enforceSmallerUnverifiedShare)
  it('bounds one client share without evicting its live reservations', enforceBoundedClientShareWithoutEviction)
  it('keeps a caller claim unverified after its parent transaction lookup', keepNodeLookupInUnverifiedShare)
  it('keeps forty attached-parent scopes below the reduced global cap', resistAttachedParentScopeFill)
  it('keeps forty greedy caller-supplied scopes from refusing another client', resistCallerSuppliedScopeFill)
})
