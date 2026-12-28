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
 * The one place this service reads process.env (CODE-STYLE.md, Module shape).
 *
 * Every name is a GETTER, not a value captured once at require time: the
 * prior call sites all read process.env live, per call, and several tests
 * set process.env mid-test expecting that. A plain object literal would
 * freeze every value at the first require and silently stop reacting, which
 * would be an unwanted behaviour change. A getter keeps the
 * read live while still confining the actual process.env access to this
 * file, which is the rule this file exists to satisfy.
 *
 * A name whose call site coerces the value (parseInt, parseFloat, a bound
 * check) keeps the RAW STRING here and coerces at the call site exactly as it
 * did before: the value moved, the type decision did not, so no behaviour
 * changed. A name with a single agreed default across every prior read
 * carries that default here instead.
 */
'use strict';

const { VALIDATOR_WIRE_FORMATS, isValidatorWireAction } = require('../protocol/validator_wire_actions')
const { isPrelaunchSeedSource } = require('./prelaunch_seed_sources')
const { OperationalError } = require('../build/errors')

const config = {
    // codemod:env-entries
    get ENCODER_MAINTENANCE_FILE() { return process.env.ENCODER_MAINTENANCE_FILE; },
    get NETWORK() { return process.env.NETWORK || ''; },
    get XCHAIN_COMPRESSION_DEFAULT() { return process.env.XCHAIN_COMPRESSION_DEFAULT; },
    // Raw pass-throughs: the reading module still parses/bounds-checks these,
    // src/common/config.js only stops the process.env read happening outside it.
    get SUGGESTED_FEE_MAX_PER_VBYTE() { return process.env.SUGGESTED_FEE_MAX_PER_VBYTE; },
    get MAX_CPFP_UPLIFT_SAT() { return process.env.MAX_CPFP_UPLIFT_SAT; },
    get NODE_RPC_TIMEOUT() { return process.env.NODE_RPC_TIMEOUT; },
    get CREATE_TX_DEADLINE_MS() { return process.env.CREATE_TX_DEADLINE_MS; },
    get FEE_NO_ESTIMATE_RELAY_MULTIPLIER() { return process.env.FEE_NO_ESTIMATE_RELAY_MULTIPLIER; },
    get FEE_ESTIMATE_SANITY_CEILING() { return process.env.FEE_ESTIMATE_SANITY_CEILING; },
    // Deploy-manifest replica declaration; see src/server/single_instance_guard.js.
    get ENCODER_REPLICAS() { return process.env.ENCODER_REPLICAS; },
    // src/server/single_instance_guard.js's real-environment defaults (its `env`
    // parameter defaults to this object; tests still inject their own).
    get ENCODER_INSTANCE_LOCK_FILE() { return process.env.ENCODER_INSTANCE_LOCK_FILE; },
    get ENCODER_API_PORT() { return process.env.ENCODER_API_PORT; },
    // Unset-preserving network value for call sites that distinguish undefined from empty.
    get NETWORK_RAW() { return process.env.NETWORK; },
    get NODE_URL() { return process.env.NODE_URL; },
    get NODE_PORT() { return process.env.NODE_PORT; },
    get NODE_USER() { return process.env.NODE_USER; },
    get NODE_PASSWORD() { return process.env.NODE_PASSWORD; },
    get UTXO_TRACKER_URL() { return process.env.UTXO_TRACKER_URL; },
    get UTXO_TRACKER_API_PORT() { return process.env.UTXO_TRACKER_API_PORT; },
    get UTXO_TRACKER_PROFILE() { return process.env.UTXO_TRACKER_PROFILE; },
    get MAX_FEE_RATE_KB() { return process.env.MAX_FEE_RATE_KB; },
    get MAX_FEE_RATE_MULTIPLIER() { return process.env.MAX_FEE_RATE_MULTIPLIER; },
    get UTXO_TRACKER_MAX_LAG_BLOCKS() { return process.env.UTXO_TRACKER_MAX_LAG_BLOCKS; },
    get DUST_AMOUNT() { return process.env.DUST_AMOUNT; },
    get API_KEY() { return process.env.API_KEY; },
    get CORS_ORIGIN() { return process.env.CORS_ORIGIN; },
    get ENCODER_TRUST_PROXY() { return process.env.ENCODER_TRUST_PROXY; },
    get ENCODER_RATE_LIMIT_RPM() { return process.env.ENCODER_RATE_LIMIT_RPM; },
    get ENCODER_MAX_CONCURRENT_PROBES() { return process.env.ENCODER_MAX_CONCURRENT_PROBES; },
    get ENCODER_TRACKER_PROBE_TTL_MS() { return process.env.ENCODER_TRACKER_PROBE_TTL_MS; },
    get ENCODER_MAX_CONCURRENT_REQUESTS() { return process.env.ENCODER_MAX_CONCURRENT_REQUESTS; },
    get ENCODER_MAX_RPC_BATCH() { return process.env.ENCODER_MAX_RPC_BATCH; },
    get ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE() { return process.env.ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE; },
    get ENCODER_MAX_RESERVATIONS() { return process.env.ENCODER_MAX_RESERVATIONS; },
    get ENCODER_MAX_PREV_TX_BYTES() { return process.env.ENCODER_MAX_PREV_TX_BYTES; },
    get ENCODER_MAX_PREV_TX_BYTES_PER_BUILD() { return process.env.ENCODER_MAX_PREV_TX_BYTES_PER_BUILD; },
    get ENCODER_MAX_INFLIGHT_PREV_TX_BYTES() { return process.env.ENCODER_MAX_INFLIGHT_PREV_TX_BYTES; },
    get ENCODER_MAX_PREV_TX_BYTES_PER_CLIENT() { return process.env.ENCODER_MAX_PREV_TX_BYTES_PER_CLIENT; },
    get ENCODER_MAX_CONCURRENT_PREV_TX_FETCHES() { return process.env.ENCODER_MAX_CONCURRENT_PREV_TX_FETCHES; },
    get ENCODER_MAX_PSBT_BYTES() { return process.env.ENCODER_MAX_PSBT_BYTES; },
    get ENCODER_MAX_PSBT_BYTES_PER_REQUEST() { return process.env.ENCODER_MAX_PSBT_BYTES_PER_REQUEST; },
    get ENCODER_MAX_PSBT_BYTES_PER_CLIENT() { return process.env.ENCODER_MAX_PSBT_BYTES_PER_CLIENT; },
    get ENCODER_MAX_INFLIGHT_PSBT_BYTES() { return process.env.ENCODER_MAX_INFLIGHT_PSBT_BYTES; },
    get ENCODER_RESPONSE_WRITE_TIMEOUT_MS() { return process.env.ENCODER_RESPONSE_WRITE_TIMEOUT_MS; },
    // Operator override of the mainnet prelaunch refusal; raw string, parsed by assertNotMainnetPrelaunch below.
    get ENCODER_MAINNET_PRELAUNCH_OVERRIDE() { return process.env.ENCODER_MAINNET_PRELAUNCH_OVERRIDE; },
};

// Unix time (2027-01-01T00:00:00Z) before which a mainnet encoder builds only validator actions.
const MAINNET_LAUNCH_TS = 1798761600
const OVERRIDE_TRUE = new Set(['1', 'true', 'yes', 'on'])

// create_tx guard: a mainnet encoder refuses a build before launch (-32010 MAINNET_PRELAUNCH) unless
// its data is a validator wire action by name and format, the set consensus admits pre-launch, or
// ENCODER_MAINNET_PRELAUNCH_OVERRIDE is 1/true/yes/on, read live.
function assertNotMainnetPrelaunch(encoder, params, source, coin, now = Date.now) {
    if (encoder.consensusNetwork !== 'mainnet' || Math.floor(now() / 1000) >= MAINNET_LAUNCH_TS) return
    if (OVERRIDE_TRUE.has(String(config.ENCODER_MAINNET_PRELAUNCH_OVERRIDE || '').trim().toLowerCase())) return
    const data = Buffer.isBuffer(params.data) ? params.data.toString('utf8') : params.data
    if (isValidatorWireAction(data)) return
    if (isPrelaunchSeedSource(source, coin)) return
    const e = new Error('Mainnet is not open yet: only validator actions can be built before launch')
    e.code = -32010
    e.data = { reason: 'MAINNET_PRELAUNCH', opens_at: MAINNET_LAUNCH_TS }
    throw e
}

// Unix time from which a mainnet encoder builds cross-chain orders and swaps.
// This stays closed until the indexer has a consensus-safe reopening height.
const MAINNET_CROSS_CHAIN_OFFERS_TS = 9999999999

function normalizedWireField(value) {
    return String(value == null ? '' : value).trim().toUpperCase()
}

// Refuse only new ORDER and SWAP offers whose give and get coins name different
// chains. Cancels and edits have no get coin. XBRIDGE is a separate action.
function assertMainnetCrossChainOffersOpen(encoder, params, now = Date.now) {
    if (encoder.consensusNetwork !== 'mainnet' ||
        Math.floor(now() / 1000) >= MAINNET_CROSS_CHAIN_OFFERS_TS) return

    const data = Buffer.isBuffer(params.data) ? params.data.toString('utf8') : String(params.data || '')
    const commands = data.split(';').map(command => command.split('|'))
    const isBatch = normalizedWireField(commands[0][0]) === 'BATCH'
    // BATCH|VERSION|COMMAND;COMMAND: the first command follows the two batch fields.
    if (isBatch) commands[0] = commands[0].slice(2)

    const closed = (isBatch ? commands : commands.slice(0, 1)).find(fields => {
        const action = normalizedWireField(fields[0])
        const giveCoin = normalizedWireField(fields[2])
        const getCoin = normalizedWireField(fields[6])
        return (action === 'ORDER' || action === 'SWAP') && Number(fields[1]) === 0 &&
            giveCoin && getCoin && giveCoin !== getCoin
    })
    if (!closed) return

    throw new OperationalError('MAINNET_CROSS_CHAIN_OFFERS_CLOSED',
        'Orders and swaps between two chains are not open on mainnet yet',
        { action: normalizedWireField(closed[0]) })
}

module.exports = config;
Object.defineProperties(config, {
    MAINNET_LAUNCH_TS: { value: MAINNET_LAUNCH_TS },
    VALIDATOR_WIRE_FORMATS: { value: VALIDATOR_WIRE_FORMATS },
    assertNotMainnetPrelaunch: { value: assertNotMainnetPrelaunch },
    assertMainnetCrossChainOffersOpen: { value: assertMainnetCrossChainOffersOpen },
})
