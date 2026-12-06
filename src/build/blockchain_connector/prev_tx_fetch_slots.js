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

'use strict';

const config = require('../../common/config');
const { OperationalError } = require('../errors');
const { currentReservationScope } = require('../../server/request_resources');

const DEFAULT_MAX_CONCURRENT_PREV_TX_FETCHES = 8;
// Waiters queue per client scope; Map order is the round-robin order of scopes.
const slots = { active: 0, queues: new Map() };

// Read the slot count: unset or malformed keeps the default, 0 disables the limit.
function fetchSlotLimit() {
    const raw = config.ENCODER_MAX_CONCURRENT_PREV_TX_FETCHES;
    const value = Number(raw);
    if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_MAX_CONCURRENT_PREV_TX_FETCHES;
    return Number.isSafeInteger(value) && value >= 0 ? value : DEFAULT_MAX_CONCURRENT_PREV_TX_FETCHES;
}

// Serve the oldest waiter of the next client scope, then move that scope to the
// back, so one client's queued fetches cannot delay every other client's.
function nextWaiter() {
    for (const [scope, queue] of slots.queues) {
        const waiter = queue.shift();
        slots.queues.delete(scope);
        if (queue.length > 0) slots.queues.set(scope, queue);
        return waiter;
    }
    return null;
}

function dropWaiter(scope, waiter) {
    const queue = slots.queues.get(scope);
    if (!queue) return;
    const index = queue.indexOf(waiter);
    if (index !== -1) queue.splice(index, 1);
    if (queue.length === 0) slots.queues.delete(scope);
}

function makeRelease() {
    let released = false;
    return () => {
        if (released) return;
        released = true;
        const next = nextWaiter();
        if (next) {
            clearTimeout(next.timer);
            next.resolve();
        } else {
            slots.active = Math.max(0, slots.active - 1);
        }
    };
}

// Wait for a previous-transaction fetch slot. Each slot may buffer one capped
// node response, so the slot count bounds that memory. Excess fetches queue
// instead of failing; only a wait longer than waitMs is refused.
async function acquirePrevTxFetchSlot(waitMs) {
    const limit = fetchSlotLimit();
    if (limit === 0 || slots.active < limit) {
        slots.active++;
        return makeRelease();
    }
    const scope = currentReservationScope();
    await new Promise((resolve, reject) => {
        const waiter = { resolve, timer: null };
        waiter.timer = setTimeout(() => {
            dropWaiter(scope, waiter);
            reject(new OperationalError(
                'PREV_TX_FETCH_BUSY',
                'The encoder is at its previous-transaction fetch limit; retry shortly',
                { limit }
            ));
        }, waitMs);
        if (!slots.queues.has(scope)) slots.queues.set(scope, []);
        slots.queues.get(scope).push(waiter);
    });
    return makeRelease();
}

function prevTxFetchSlotStats() {
    let queued = 0;
    for (const queue of slots.queues.values()) queued += queue.length;
    return { active: slots.active, queued };
}

module.exports = { acquirePrevTxFetchSlot, prevTxFetchSlotStats };
