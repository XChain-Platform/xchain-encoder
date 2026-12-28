/*********************************************************************
 *
 * Copyright © 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This file is part of XChain Platform. Licensed under the GNU Affero
 * General Public License v3.0 or later; see LICENSE.md. A commercial
 * license (without AGPL source-disclosure terms) is available -
 * contact legal@dankest.llc.
 *
 **********************************************************************
 *
 * XChain Encoder - Request Resource Scope
 *
 ********************************************************************/

'use strict'

const { AsyncLocalStorage } = require('node:async_hooks')
const { ipKeyGenerator } = require('express-rate-limit')
const config = require('../common/config')
const { OperationalError } = require('../build/errors')

const DEFAULT_RESERVATION_SCOPE = 'library'
const DEFAULT_MAX_PREV_TX_BYTES_PER_CLIENT = 16 * 1024 * 1024
const DEFAULT_MAX_PSBT_BYTES_PER_CLIENT = 32 * 1024 * 1024
const DEFAULT_RESPONSE_WRITE_TIMEOUT_MS = 30 * 1000
const storage = new AsyncLocalStorage()
const leaseStorage = new AsyncLocalStorage()
const prevTxPool = { total: 0, byScope: new Map() }
const psbtPool = { total: 0, byScope: new Map() }
const IPV6_CLIENT_SUBNET = 56

function clientKeyFromIp (ip) {
    return ipKeyGenerator(String(ip || 'unknown'), IPV6_CLIENT_SUBNET)
}

function rateLimitClientKey (req) {
    return ipKeyGenerator(String(req.ip || 'unknown'), IPV6_CLIENT_SUBNET)
}

const PREV_TX_REFUSALS = {
    client: (limitBytes) => new OperationalError(
        'PREV_TX_CLIENT_LIMIT',
        'This client holds its share of previous-transaction memory; retry after its other builds finish',
        { limitBytes }
    ),
    global: (limitBytes) => new OperationalError(
        'PREV_TX_MEMORY_BUSY',
        'The encoder is at its previous-transaction memory limit; retry shortly',
        { limitBytes }
    )
}
const PSBT_REFUSALS = {
    client: (limitBytes) => new OperationalError(
        'PSBT_CLIENT_LIMIT',
        'This client holds its share of PSBT response memory; read its other responses first',
        { limitBytes }
    ),
    global: (limitBytes) => new OperationalError(
        'PSBT_MEMORY_BUSY',
        'The encoder is at its PSBT response memory limit; retry shortly',
        { limitBytes }
    )
}

// Read a byte or time setting: unset or malformed keeps the default, 0 disables it.
function limitSetting (raw, fallback) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
    const value = Number(raw)
    return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

// Charge bytes to one client scope and to the process. The client share keeps one
// caller from holding the whole pool; the global limit bounds the process.
function charge (pool, scope, bytes, limits, refusals) {
    const held = pool.byScope.get(scope) || 0
    if (limits.client > 0 && held + bytes > limits.client) {
        throw refusals.client(limits.client)
    }
    if (limits.global > 0 && pool.total + bytes > limits.global) {
        throw refusals.global(limits.global)
    }
    pool.total += bytes
    pool.byScope.set(scope, held + bytes)
}

function discharge (pool, scope, bytes) {
    if (!(bytes > 0)) return
    pool.total = Math.max(0, pool.total - bytes)
    const left = (pool.byScope.get(scope) || 0) - bytes
    if (left > 0) pool.byScope.set(scope, left)
    else pool.byScope.delete(scope)
}

function makeStore (resources = {}) {
    return {
        reservationScope: resources.reservationScope || DEFAULT_RESERVATION_SCOPE,
        abortController: new AbortController(),
        psbtBytes: 0,
        ended: false,
        pending: 0
    }
}

// Release a request's PSBT bytes only once its connection has ended AND no build
// it started is still running: a batch keeps building after a client hangs up,
// and those results stay in memory until the batch settles.
function settleStore (store) {
    if (!store.ended || store.pending > 0) return
    discharge(psbtPool, store.reservationScope, store.psbtBytes)
    store.psbtBytes = 0
}

function endStore (store) {
    if (!store.ended) {
        store.abortController.abort(new OperationalError('REQUEST_CLOSED', 'The request ended while work was still pending'))
    }
    store.ended = true
    settleStore(store)
}

async function runWithRequestResources (resources, fn) {
    const store = makeStore(resources)
    return storage.run(store, async () => {
        try {
            return await fn()
        } finally {
            endStore(store)
        }
    })
}

// Destroy a response still unsent this long after end(), so a client that stops
// reading cannot keep its buffered PSBT bytes, and their pool share, indefinitely.
function armWriteDeadline (res, store, onArm) {
    const end = res.end
    if (typeof end !== 'function') return
    res.end = function endWithDeadline (...args) {
        res.end = end
        const result = end.apply(this, args)
        const timeoutMs = limitSetting(config.ENCODER_RESPONSE_WRITE_TIMEOUT_MS, DEFAULT_RESPONSE_WRITE_TIMEOUT_MS)
        if (timeoutMs > 0 && store.psbtBytes > 0 && !res.writableFinished) {
            const timer = setTimeout(() => {
                if (!res.writableFinished) res.destroy()
            }, timeoutMs)
            timer.unref()
            onArm(timer)
        }
        return result
    }
}

function requestResourceScope (req, res, next) {
    const store = makeStore({ reservationScope: `ip:${clientKeyFromIp(req.ip)}` })
    storage.run(store, () => {
        let deadline = null
        const release = () => {
            if (deadline) clearTimeout(deadline)
            endStore(store)
        }
        res.once('finish', release)
        res.once('close', release)
        armWriteDeadline(res, store, (timer) => { deadline = timer })
        next()
    })
}

function currentReservationScope () {
    const store = storage.getStore()
    return store ? store.reservationScope : DEFAULT_RESERVATION_SCOPE
}

function currentRequestSignal () {
    return storage.getStore()?.abortController.signal
}

// Run one build and its serialization as tracked request work. Previous-transaction
// copies live in the build's PSBT until it is serialized, so the lease releases
// when fn settles, whether it returns or throws; the request's PSBT bytes stay
// held until its last build settles.
async function withBuildResources (fn) {
    const store = storage.getStore()
    const lease = { scope: currentReservationScope(), bytes: 0, released: false }
    if (store) store.pending++
    return leaseStorage.run(lease, async () => {
        try {
            return await fn()
        } finally {
            lease.released = true
            discharge(prevTxPool, lease.scope, lease.bytes)
            lease.bytes = 0
            if (store) {
                store.pending--
                settleStore(store)
            }
        }
    })
}

function reservePrevTxBytes (bytes, globalLimit) {
    const lease = leaseStorage.getStore()
    if (!lease || lease.released) return
    const limits = {
        client: limitSetting(config.ENCODER_MAX_PREV_TX_BYTES_PER_CLIENT, DEFAULT_MAX_PREV_TX_BYTES_PER_CLIENT),
        global: globalLimit
    }
    charge(prevTxPool, lease.scope, bytes, limits, PREV_TX_REFUSALS)
    lease.bytes += bytes
}

// Refuse a charge made outside tracked build work after the connection ended:
// nothing would release it, and its response can no longer be written.
function reservePsbtBytes (bytes, requestLimit, globalLimit) {
    const store = storage.getStore()
    if (!store) return
    if (store.ended && store.pending === 0) {
        throw new OperationalError('REQUEST_CLOSED', 'The request ended before its PSBT was serialized')
    }
    if (requestLimit > 0 && store.psbtBytes + bytes > requestLimit) {
        throw new OperationalError(
            'PSBT_RESPONSE_LIMIT',
            'This request exceeds the PSBT response byte budget; split the batch',
            { limitBytes: requestLimit }
        )
    }
    const limits = {
        client: limitSetting(config.ENCODER_MAX_PSBT_BYTES_PER_CLIENT, DEFAULT_MAX_PSBT_BYTES_PER_CLIENT),
        global: globalLimit
    }
    charge(psbtPool, store.reservationScope, bytes, limits, PSBT_REFUSALS)
    store.psbtBytes += bytes
}

function resourceUsage () {
    return { prevTxBytes: prevTxPool.total, psbtBytes: psbtPool.total }
}

module.exports = {
    DEFAULT_RESERVATION_SCOPE,
    clientKeyFromIp,
    rateLimitClientKey,
    currentReservationScope,
    currentRequestSignal,
    requestResourceScope,
    reservePsbtBytes,
    reservePrevTxBytes,
    resourceUsage,
    runWithRequestResources,
    withBuildResources
}
