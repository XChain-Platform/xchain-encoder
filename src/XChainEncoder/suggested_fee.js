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
 *
 * XChain Encoder - Suggested mainnet fee rates
 *
 * Reads what the node says about its mempool, so a suggested rate stays near
 * what confirms while there is room and follows the node when blocks are full
 *
 ********************************************************************/

const { isTestNetworkKey } = require('./fee_policy.js')
const { QUIET_SUGGESTED_FEE_BY_NETWORK, NO_ESTIMATE_SUGGESTED_FEE_BY_NETWORK } = require('./constants.js')
const { feeEstimateSanityCeiling } = require('../build/blockchain_connector/rpc_helpers')
const { OperationalError } = require('../build/errors')

// The node's rate for the quiet-rule target in coin per kB, or null without one.
async function readQuietBaseFeePerKb(connector, targetBlocks){
    try {
        const feerate = Number(await connector.getFeePerKilobyte(targetBlocks))
        return feerate > 0 ? feerate : null
    } catch (_) {
        return null
    }
}

// What the node's mempool says about a suggestion on a mainnet: the rate it
// currently evicts under, and the quiet base rate where the chain has a quiet
// rule and everything waiting fits in one block. A test chain keeps its own
// ceiling and reads nothing. Anything the node does not answer stays null, which
// leaves the node's own estimate untouched: a failed read never lowers a rate.
// A caller pricing one tier names it, which skips the base rate no ceiling needs.
async function readSuggestionContext(connector, networkKey, tier = null){
    if (isTestNetworkKey(networkKey)) return null
    let mempool
    try { mempool = await connector.getMempoolInfo() } catch (_) { return null }
    const minFee = Number(mempool && mempool.mempoolminfee)
    const context = { mempoolMinFeePerKb: minFee > 0 ? minFee : null, quietBaseFeePerKb: null }
    const rule = QUIET_SUGGESTED_FEE_BY_NETWORK[String(networkKey).toLowerCase()]
    const waiting = mempool ? mempool.bytes : undefined
    if (!rule || (tier && !rule.multiplier[tier])) return context
    if (!Number.isFinite(waiting) || waiting > rule.blockBytes) return context
    context.quietBaseFeePerKb = await readQuietBaseFeePerKb(connector, rule.targetBlocks)
    return context
}

// The least rate (coin per kB) the node takes right now: its relay minimum, or the
// minimum of its mempool where that is higher. Every cap yields to this rate, so it is
// held to the same sanity ceiling as the node's estimate, and refused rather than
// clamped: a payment under a true minimum would not relay.
function nodeMinimumFeePerKb(networkKey, relayFeePerKb, context){
    const minimum = Math.max(relayFeePerKb, (context && context.mempoolMinFeePerKb) || 0)
    const ceiling = feeEstimateSanityCeiling(networkKey)
    if (minimum <= ceiling) return minimum
    throw new OperationalError('NODE_MINIMUM_FEE_UNUSABLE',
        `the coin node asks for at least ${minimum} coin per kB, above the ${ceiling} per kB this encoder accepts as real; ` +
        'check the node, or retry once its minimum falls', { minimumFeePerKb: minimum, ceilingFeePerKb: ceiling })
}

// The rate (base units per vByte) to suggest for a tier when the node answers
// but has no estimate, or null on a chain without one.
function noEstimateSuggestion(networkKey, tier){
    const rates = NO_ESTIMATE_SUGGESTED_FEE_BY_NETWORK[String(networkKey).toLowerCase()]
    return rates ? rates[tier] : null
}

module.exports = { readSuggestionContext, nodeMinimumFeePerKb, noEstimateSuggestion }
