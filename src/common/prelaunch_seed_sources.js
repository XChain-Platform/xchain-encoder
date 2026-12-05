/*********************************************************************
 *
 * Copyright (c) 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 ********************************************************************/

'use strict'

const PRELAUNCH_SEED_SOURCES = Object.freeze({ 'BTC:mainnet': Object.freeze(['1XChain3M4uRwcHqt4XuhVBUQ8cL4qQsA']), 'LTC:mainnet': Object.freeze([]), 'DOGE:mainnet': Object.freeze([]) });

function isPrelaunchSeedSource (source, coin) {
    if (typeof source !== 'string' || source.length === 0) return false
    if (typeof coin !== 'string' || coin.length === 0) return false
    const key = coin + ':mainnet'
    if (!Object.prototype.hasOwnProperty.call(PRELAUNCH_SEED_SOURCES, key)) return false
    const sources = PRELAUNCH_SEED_SOURCES[key]
    return Array.isArray(sources) && sources.includes(source)
}

module.exports = { PRELAUNCH_SEED_SOURCES, isPrelaunchSeedSource }
