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
 * XChain Encoder - UTXO Tracker Class
 *
 * This file handles getting UTXO information from an xchain-utxo-tracker instance
 *
 ********************************************************************/

const axios = require('axios')
const { getLogger } = require('../observability');
const { knownTrackerReason, trackerErrorMessage, callerSafeError, trackerNumber, trackerBlockCount, logErrorOnce } = require('../common/error_sanitize');
const logger = getLogger();
const { isRemoteProfile, throwIfRefused, trackerUnreachableError, trackerSyncMissingError } = require('../XChainEncoder/trackerless_profile.js')

// How long to wait on the tracker before giving up on a request.
const TRACKER_TIMEOUT = 15000
const RATE_LIMIT_READINESS_TTL_MS = 30 * 1000

// A valid on-chain txid is exactly 64 hex characters. The tracker can emit a
// shorter zero-hash sentinel in edge cases; reject it here rather than letting
// it reach bitcoinjs-lib's psbt.addInput() and throw at construction time.
const HEX_64_RE = /^[0-9a-fA-F]{64}$/

const DEFAULT_MAX_ADDRESS_UTXOS = 10000
const UTXO_SET_TOO_LARGE = 'UTXO_SET_TOO_LARGE'
const UTXO_PAGE_LIMIT = 10000
const MAX_UTXO_PAGES = 1000
// Page-1 restarts when the snapshot moves mid-fetch: an address at the cap always needs a second page (the tracker
// sends a cursor on a full 10000-row page). Small, as each restart re-reads every page against the tracker's budget.
const MAX_SNAPSHOT_RESTARTS = 2
function maxAddressUtxos(raw){
    raw = Number(raw)
    return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_ADDRESS_UTXOS
}
function assertWithinUtxoCap(count, cap){
    if (count > cap) {
        const e = callerSafeError(`Address holds more than ${cap} UTXOs; refusing to return a partial set (${UTXO_SET_TOO_LARGE}). Consolidate the address or build with a caller-supplied utxos set`)
        e.code = UTXO_SET_TOO_LARGE
        e.utxoCap = cap
        throw e
    }
}

// Do two pages of one paginated fetch describe the SAME chain state?
//
// Every get_utxos page carries its own `sync` sibling, and a multi-page fetch is
// several separate reads of a store that keeps moving between them. Only the LAST
// page's `sync` survives the merge, so a rollback between page N and page N+1 leaves
// outputs the rewind orphaned sitting in the early pages while the freshness gate in
// XChainEncoder reads the final page and sees a healthy tracker. Selection then builds
// a PSBT over an outpoint the node no longer recognizes.
//
// Any height movement counts as a different snapshot, not just a backward one: a rewind
// that re-applies to a HIGHER height looks like forward progress on height alone. Each page
// sibling also carries the tracker's reorg_count (the counter get_sync_status reports), the
// first signal of a rewind that re-applies to the SAME height. The committed_hash a page was
// read at names its chain exactly, so it also catches a same-height swap the counter missed
// (a reset counter after a restart, or a rollback the counter never recorded). A mempool
// epoch also refuses pages whose spend filtering came from different mempool commits. All are
// typeof-guarded, so a page without them still gets the height check. Erring toward a refusal is the direction
// every other gate on this path takes. The tracker's pager contract is to restart from page 1 when the
// snapshot moves, so fetchAllUtxoPages does, MAX_SNAPSHOT_RESTARTS times, before it refuses; a halted,
// unsynced or ahead-of-node tracker refuses at once.
//
// Returns a reason string when the pages disagree, null when they are one snapshot.
function snapshotDivergence(first, later){
    if (!first || !later) return null
    const stopped = trackerStoppedServing(later)
    if (stopped) return stopped
    if (typeof first.tracker_height === 'number' && typeof later.tracker_height === 'number' &&
        first.tracker_height !== later.tracker_height){
        return 'the tracker moved from height ' + trackerNumber(first.tracker_height) + ' to ' + trackerNumber(later.tracker_height) + ' mid-fetch'
    }
    if (typeof first.reorg_count === 'number' && typeof later.reorg_count === 'number' &&
        first.reorg_count !== later.reorg_count){
        return 'the tracker recorded a reorg mid-fetch (reorg_count ' + trackerNumber(first.reorg_count) + ' to ' + trackerNumber(later.reorg_count) + ')'
    }
    if (typeof first.mempool_epoch === 'number' && typeof later.mempool_epoch === 'number' &&
        first.mempool_epoch !== later.mempool_epoch){
        return 'the tracker mempool changed mid-fetch (mempool_epoch ' + trackerNumber(first.mempool_epoch) + ' to ' + trackerNumber(later.mempool_epoch) + ')'
    }
    // Refuse when the pages were read on different chains at one height (hashes are not echoed: upstream text).
    if (typeof first.committed_hash === 'string' && typeof later.committed_hash === 'string' && first.committed_hash !== later.committed_hash){
        return 'the tracker switched to a different chain tip mid-fetch'
    }
    return null
}

// The divergences a restart cannot cure: the tracker has stopped serving a usable view.
function trackerStoppedServing(later){
    if (later.halted === true) return 'the tracker halted mid-fetch (' + (knownTrackerReason(later.halt_reason) || 'unrecoverable reorg') + ')'
    if (later.synced === false) return 'the tracker stopped reporting synced mid-fetch'
    if (typeof later.lag === 'number' && later.lag < 0) return 'the tracker went ' + trackerBlockCount(-later.lag) + ' blocks ahead of the node mid-fetch'
    return null
}

// Pre-flight: refuse to fetch UTXOs while the tracker is lagging the
// chain tip. A stale UTXO view can select already-spent outputs and
// produce transactions the network rejects, which would otherwise fail
// silently. Converting this into an explicit, catchable error lets
// callers (e.g. the oracle PRICE submission path) surface or retry.
// Resolves to the status it judged, so a caller reuses it instead of another request.
async function assertTrackerReady(tracker){
    if (isRemoteProfile(tracker.profile)) return assertRemoteTrackerReady(tracker)
    try {
        const syncStatus = await tracker.getSyncStatus()
        const lag = syncStatus.lag
        if (lag === null || typeof lag === 'undefined') {
            throw callerSafeError('utxo-tracker has not indexed any blocks yet; refusing to fetch UTXOs')
        }
        // Halt is a verdict the tracker publishes independently of `synced`: it
        // has stopped polling on an unrecoverable reorg and its store is frozen,
        // possibly mid-rollback. A frozen height whose lag still looked acceptable
        // sailed past both checks below, so gate on it first.
        if (syncStatus.halted === true) {
            throw callerSafeError(`utxo-tracker is halted (${knownTrackerReason(syncStatus.halt_reason) || 'unrecoverable reorg'}); refusing to fetch UTXOs`)
        }
        // A negative lag means our committed tip is ABOVE the node's, i.e. the node
        // reset or reindexed below us and those outputs sit in blocks it no longer
        // recognizes. Checked here as well as at the tracker so an un-upgraded
        // tracker still reporting synced:true cannot authorize selection over
        // orphaned UTXOs (the fail-open boundary's own guard).
        if (lag < 0) {
            throw callerSafeError(`utxo-tracker is ${trackerBlockCount(-lag)} blocks ahead of the node (node reset or reorged below its tip); refusing to fetch UTXOs`)
        }
        // Delegate the sync verdict to the tracker, which computes `synced`
        // against its own authoritative threshold. Avoids drift from keeping
        // a local copy of the threshold here.
        if (!syncStatus.synced) {
            throw callerSafeError(`utxo-tracker is lagging by ${trackerBlockCount(lag)} blocks; refusing to fetch UTXOs`)
        }
        // Block sync flips true before the first mempool rebuild finishes, and until
        // it does the empty mempool index cannot filter a confirmed output already
        // spent in the node's mempool, so the fetch hands back unspendable inputs.
        // Same refusal create_tx makes as UTXO_TRACKER_NOT_READY; strict === false
        // keeps a tracker predating the field on the fail-open path.
        // Ordered LAST of the three, most specific cause first, exactly as
        // XChainEncoder.js orders its own gates: get_sync_status derives
        // mempool_ready as `synced && isMempoolReconverged()`, so a merely
        // lagging tracker de-asserts it too, and checking it first blamed
        // mempool reconvergence for a fault that is really block lag.
        if (syncStatus.mempool_ready === false) {
            throw callerSafeError('utxo-tracker has not reconverged its mempool yet, so an already-spent confirmed output cannot be filtered; refusing to fetch UTXOs')
        }
        return syncStatus
    } catch (error) {
        logErrorOnce(logger, 'Error checking UTXO tracker sync status:', error);
        throw error;
    }
}

// Remote profile: the tracker is mandatory, so a transport failure, an empty
// status and every missing or negative freshness signal refuse with a typed code.
async function assertRemoteTrackerReady(tracker){
    let status
    try {
        status = await tracker.getSyncStatus()
    } catch (error) {
        logErrorOnce(logger, 'Error checking UTXO tracker sync status:', error);
        throw error.syncMissing ? trackerSyncMissingError() : trackerUnreachableError(error)
    }
    try {
        throwIfRefused(tracker.profile, status, tracker.maxLagBlocks)
    } catch (error) {
        logErrorOnce(logger, 'Error checking UTXO tracker sync status:', error);
        throw error
    }
    return status
}

// One get_utxos page: `cursor` is the previous page's nextCursor, absent on
// the first page. Returns the JSON-RPC response body as the tracker sent it.
async function fetchUtxoPage(tracker, address, limit, cursor){
    const params = { address, limit }
    if (cursor !== undefined) {
        params.after = cursor
    }

    const data = {
        jsonrpc: '2.0',
        method: 'get_utxos',
        params,
        id: 1
    };

    const response = await axios.post(tracker.url, data, {
        timeout: TRACKER_TIMEOUT
    });

    return response.data;
}

// Unwrap one page's result, or throw the error the tracker sent in its place.
// A malformed tracker reply is the tracker's fault, never the caller's, so every
// shape refusal in this file is a plain Error, never the TypeError the API reads as bad params.
function readUtxoResult(responseData){
    // Verify structure or surface the tracker's structured error.
    if (responseData.result && typeof responseData.result === 'object' && responseData.result !== null) {
        const result = responseData.result
        if (!Array.isArray(result.utxos)) {
            throw callerSafeError('UTXO tracker result missing utxos array')
        }
        return result
    }
    // Surface the structured error the tracker returned (e.g. ADDRESS_TOO_LARGE,
    // INVALID_CURSOR) rather than discarding it. The tracker maps these to
    // meaningful error codes/messages at the JSON-RPC layer; losing them here
    // makes the operator see the same opaque message for every failure mode.
    // Prefer err.data.code (string code forwarded by the tracker) over err.code.
    const rpcError = responseData.error
    if (rpcError && (rpcError.message || rpcError.code || rpcError.data?.code)) {
        const rawCode = rpcError.data?.code || rpcError.code
        throw callerSafeError(trackerErrorMessage(rawCode))
    }
    throw callerSafeError('Error getting utxos: empty result')
}

// Throw when a later page's `sync` sibling describes a different chain state
// from page 1's (see snapshotDivergence). snapshotMoved marks the ones a restart can cure.
function assertSameSnapshot(firstPageSync, pageSync, address){
    const divergence = snapshotDivergence(firstPageSync, pageSync)
    if (divergence) {
        const e = callerSafeError(`utxo-tracker chain state changed while paginating utxos for ${address}: ` +
            `${divergence}; refusing to merge pages read at different chain states (retry the request)`)
        e.snapshotMoved = !trackerStoppedServing(pageSync)
        throw e
    }
}

// Validate one page's rows and append them to the running set (plain Error on a
// bad row, as in readUtxoResult above: a malformed row is the tracker's fault).
function appendPageUtxos(utxos, allUtxos){
    // pageOffset is the count before this page so globalIdx matches what a single-page caller would see.
    const pageOffset = allUtxos.length
    for (let i = 0; i < utxos.length; i++) {
        const u = utxos[i]
        const globalIdx = pageOffset + i
        if (typeof u !== 'object' || u === null || typeof u.txid !== 'string' ||
            typeof u.vout === 'undefined' || typeof u.value === 'undefined') {
            throw callerSafeError(`UTXO tracker returned malformed utxo at index ${globalIdx}`)
        }
        if (!HEX_64_RE.test(u.txid)) {
            throw callerSafeError(`UTXO tracker returned malformed utxo at index ${globalIdx}: txid must be a 64-character hex string`)
        }
        if (typeof u.scriptPubKey !== 'string' || u.scriptPubKey.length === 0) {
            throw callerSafeError(`UTXO tracker returned malformed utxo at index ${globalIdx}: scriptPubKey must be a non-empty string`)
        }
        if (u.confirmations == null) {
            u.confirmations = 0
        } else {
            // Mirror validateUtxoEntry: the unconfirmed filter compares `confirmations == 0` loosely, so coerce and range-check.
            const confirmations = Number(u.confirmations)
            if (!Number.isInteger(confirmations) || confirmations < 0) {
                throw callerSafeError(`UTXO tracker returned malformed utxo at index ${globalIdx}: confirmations must be a non-negative integer`)
            }
            u.confirmations = confirmations
        }
        allUtxos.push(u)
    }
}

// A repeated cursor means the tracker is cycling/stalled: abort rather than loop forever accumulating the same pages.
function assertFreshCursor(nextCursor, seenCursors, address){
    if (seenCursors.has(nextCursor)) {
        throw callerSafeError(`utxo-tracker returned a repeated pagination cursor for ${address}; aborting (stalled or hostile tracker)`)
    }
    seenCursors.add(nextCursor)
}

function mergeUtxoPage(result, state, address, tracker){
    const pageSync = (result.sync && typeof result.sync === 'object') ? result.sync : null
    if (state.pageCount === 1) {
        state.firstPageSync = pageSync
    } else {
        assertSameSnapshot(state.firstPageSync, pageSync, address)
    }
    throwIfRefused(tracker.profile, result.sync, tracker.maxLagBlocks)
    assertWithinUtxoCap(state.utxos.length + result.utxos.length, state.cap)
    appendPageUtxos(result.utxos, state.utxos)
    if (!result.nextCursor) return false
    assertFreshCursor(result.nextCursor, state.seenCursors, address)
    state.cursor = result.nextCursor
    return true
}

// Read every page at one snapshot, restarting from page 1 when the snapshot moves mid-fetch.
async function fetchAllUtxoPages(tracker, address, cap){
    for (let restarts = 0; ; restarts++) {
        try {
            return await fetchUtxoSnapshot(tracker, address, cap)
        } catch (error) {
            if (!error.snapshotMoved || restarts >= MAX_SNAPSHOT_RESTARTS) throw error
        }
    }
}

async function fetchUtxoSnapshot(tracker, address, cap){
    const state = { cap, cursor: undefined, firstPageSync: null, pageCount: 0, seenCursors: new Set(), utxos: [] }
    while (++state.pageCount <= MAX_UTXO_PAGES) {
        const pageLimit = Math.min(UTXO_PAGE_LIMIT, cap - state.utxos.length + 1)
        const responseData = await fetchUtxoPage(tracker, address, pageLimit, state.cursor)
        const result = readUtxoResult(responseData)
        if (!mergeUtxoPage(result, state, address, tracker)) {
            return { ...result, utxos: state.utxos }
        }
    }
    throw callerSafeError(`utxo-tracker returned more than ${MAX_UTXO_PAGES} pages for ${address}; aborting (buggy or hostile tracker)`)
}

class UtxoTracker {
    constructor(url, port, profile, maxLagBlocks, maxUtxos) {
        this.url = "http://"+url+":"+port
        this.port = port
        this.profile = profile
        this.maxLagBlocks = maxLagBlocks
        this.setMaxAddressUtxos(maxUtxos)
    }

    setMaxAddressUtxos(maxUtxos) {
        this.maxAddressUtxos = maxAddressUtxos(maxUtxos)
    }

    getReadinessRateLimitCarryMs(error) {
        return error?.response?.status === 429 ? RATE_LIMIT_READINESS_TTL_MS : 0
    }

    // Probe the tracker's lag behind the chain tip. Returns the parsed
    // get_sync_status result ({committed_height, committed_hash, tracker_height,
    // node_height, lag, synced}). `committed_hash` is present on trackers that
    // support same-height tip-change detection. `synced` is the tracker's own verdict (lag within its
    // threshold); callers should rely on it rather than re-deriving a local
    // threshold. Throws on transport/HTTP/shape errors so callers can treat an
    // unreachable or malformed status response as "do not proceed".
    async getSyncStatus() {
        const data = {
            jsonrpc: '2.0',
            method: 'get_sync_status',
            params: {},
            id: 1
        };

        const response = await axios.post(this.url, data, {
            timeout: TRACKER_TIMEOUT
        });

        const responseData = response.data;

        if (responseData.result && typeof responseData.result === 'object' && responseData.result !== null) {
            return responseData.result
        } else {
            const empty = callerSafeError('Error getting sync status: empty result')
            empty.syncMissing = true
            throw empty
        }
    }

    async getTxBlock(txid) {
        return (await this.lookupTxBlock(txid)).block
    }

    // { block, sync }: sync is the status the readiness gate read just before the
    // lookup, the pre-lookup snapshot a miss proof needs, at no extra request.
    async lookupTxBlock(txid) {
        const sync = await assertTrackerReady(this)
        const data = { jsonrpc: '2.0', method: 'get_tx_block', params: { txid }, id: 1 }
        const responseData = (await axios.post(this.url, data, { timeout: TRACKER_TIMEOUT })).data

        if (responseData && Object.prototype.hasOwnProperty.call(responseData, 'result')) {
            const result = responseData.result
            if (result === null || (typeof result === 'object' && !Array.isArray(result))) {
                return { block: result, sync }
            }
        }
        throw callerSafeError('Error getting transaction block: empty result')
    }

    async getUtxosFromAddress(address) {
        await assertTrackerReady(this)
        try {
            return await fetchAllUtxoPages(this, address, this.maxAddressUtxos)
        } catch (error) {
            logErrorOnce(logger, 'Error fetching UTXOs:', error);
            throw error;
        }
    }
}

module.exports = UtxoTracker
