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
 ********************************************************************/

const config = require('../common/config')

const DEFAULT_SCOPE_LIMIT = 5000
const DEFAULT_GLOBAL_LIMIT = 200000
const MIN_GLOBAL_SCOPE_SHARES = 40
const UNVERIFIED_SCOPE_DIVISOR = 10

function positiveInteger(raw, fallback) {
    const value = Number(raw)
    return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function limits() {
    const global = positiveInteger(config.ENCODER_MAX_RESERVATIONS, DEFAULT_GLOBAL_LIMIT)
    const configuredScope = positiveInteger(config.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE, DEFAULT_SCOPE_LIMIT)
    const scope = Math.min(configuredScope, Math.max(1, Math.floor(global / MIN_GLOBAL_SCOPE_SHARES)))
    return { global, scope, unverified: Math.max(1, Math.floor(scope / UNVERIFIED_SCOPE_DIVISOR)) }
}

function initialize(encoder) {
    if (!encoder.reservationCounts) encoder.reservationCounts = new Map()
    if (!encoder.unverifiedReservationCounts) encoder.unverifiedReservationCounts = new Map()
    if (!encoder.unverifiedReservations) encoder.unverifiedReservations = new Set()
}

function recordUnverified(encoder, key, scope, count) {
    encoder.unverifiedReservations.add(key)
    encoder.unverifiedReservationCounts.set(scope, count + 1)
}

function removeUnverified(encoder, key, scope) {
    if (!encoder.unverifiedReservations || !encoder.unverifiedReservations.delete(key)) return
    const remaining = Math.max(0, (encoder.unverifiedReservationCounts.get(scope) || 0) - 1)
    if (remaining === 0) encoder.unverifiedReservationCounts.delete(scope)
    else encoder.unverifiedReservationCounts.set(scope, remaining)
}

function clear(encoder) {
    if (encoder.unverifiedReservationCounts) encoder.unverifiedReservationCounts.clear()
    if (encoder.unverifiedReservations) encoder.unverifiedReservations.clear()
}

module.exports = { limits, initialize, recordUnverified, removeUnverified, clear }
