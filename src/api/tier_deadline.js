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

'use strict'

const { OperationalError } = require('../build/errors')

function tierDeadlineError (deadlineMs) {
    return new OperationalError(
        'BUILD_DEADLINE_EXCEEDED',
        `transaction build exceeded its ${deadlineMs} ms deadline after claiming 0 input(s)`,
        { deadlineMs, claimedInputCount: 0 }
    )
}

async function awaitTierByDeadline (value, deadlineAt, deadlineMs) {
    const pending = Promise.resolve(value)
    pending.catch(() => {})
    const remainingMs = deadlineAt - Date.now()
    if (remainingMs <= 0) throw tierDeadlineError(deadlineMs)
    let timer
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(tierDeadlineError(deadlineMs)), remainingMs)
    })
    try {
        return await Promise.race([pending, deadline])
    } finally {
        clearTimeout(timer)
    }
}

module.exports = { awaitTierByDeadline }
