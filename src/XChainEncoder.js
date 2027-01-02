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
 * XChain Encoder - Encoder Class
 * 
 * This file handles starting the encoder and generating transactions
 * 
 ********************************************************************/

// Must load before any PSBT is built: preserves exact satoshi values above
// 2^53-1 while adapting bitcoinjs-lib 7 to the encoder's legacy value types.
require('./build/apply_bufferutils_patch')
const bitcoin = require('bitcoinjs-lib');
const crypto = require('crypto');
const bs58check = require('bs58check')
// Held as the module object and dereferenced per call, so a test that swaps
// coins.verifyConsensusPin still reaches the constructor's pin check.
const coins = require('./coins')
const BlockchainConnector = require('./build/blockchain_connector')
const CryptoNetworks = require('./build/crypto_networks')
const UtxoTracker = require('./build/utxo_tracker')
const { resolveTrackerProfile, assertRemoteTrackerConfigured } = require('./XChainEncoder/trackerless_profile.js')
const TxSizeEstimator = require("./build/tx_size_estimator")
const { OperationalError } = require('./build/errors')
const { upstreamErrorMessage } = require('./common/error_sanitize')
const { currentRequestSignal } = require('./server/request_resources')
const util = require('node:util');
const config = require('./common/config');

const { MAGIC_WORD, TAPROOT_LEAF_VERSION, SATOSHI_UNIT, DEFAULT_SUGGESTED_FEE_MAX_PER_VBYTE, DEFAULT_MAX_CPFP_UPLIFT_SAT, DEFAULT_MAX_FEE_RATE_MULTIPLIER, RESERVATION_TTL_MS, Encoding } = require('./XChainEncoder/constants.js')
const { softDustFloorFor, envelopeTapLeafHash, ensureEccLib, asSatValue, jsonSafeSat } = require('./XChainEncoder/script_amount_helpers.js')
const { isTestNetworkKey, suggestedFeeCeilingPerByte, suggestedFeeCeilingFloorPerByte, resolveSuggestedFeePerByte, maxCpfpUpliftSat, packageFeeUpliftSatoshis } = require('./XChainEncoder/fee_policy.js')
const { classifyTrackerFreshness, resolveCallerAddress, defaultCompressionEnabled, assertRevealFundingTxMatches } = require('./XChainEncoder/request_resolution.js')
const { checkPayloadInput, compressPayload, compilePayload, classifyPayload, chooseEncoding, checkEnvelopeEncoding } = require('./XChainEncoder/build_transaction/payload_checks.js')
const { checkPolicyFlags } = require('./XChainEncoder/build_transaction/policy_flags.js')
const { resolveFeeRates } = require('./XChainEncoder/build_transaction/fee_rates.js')
const { initInputState, checkExactInputs, gatherUtxos, refuseShrunkExactInputs, filterAndOrderUtxos } = require('./XChainEncoder/build_transaction/input_candidates.js')
const { bindObfuscationKey } = require('./XChainEncoder/build_transaction/first_input_key.js')
const { prepareDataChunks, priceRevealCustomOutputs, initEmissionState, emitDataOutputs, emitCustomOutputs } = require('./XChainEncoder/build_transaction/data_outputs.js')
const { initSelection, selectFundingInputs } = require('./XChainEncoder/build_transaction/input_selection.js')
const { refuseExcessiveFee, refuseInsufficientRelayFee, upliftForAncestors, floorEstimatedFee, prefundRevealPackage, computeChange } = require('./XChainEncoder/build_transaction/fee_settlement.js')
const { holdRevealRoom } = require('./XChainEncoder/build_transaction/envelope_two_step.js')
const { refuseExcessiveActualFee } = require('./XChainEncoder/build_transaction/actual_fee_guard.js')
const { emitChangeAndPad, sweepP2shReveal, buildEnvelopeReveal } = require('./XChainEncoder/build_transaction/reveal_outputs.js')
const { refuseUnderStrippedFloor } = require('./XChainEncoder/build_transaction/stripped_floor.js')
const { finishBuild } = require('./XChainEncoder/build_transaction/build_result.js')




// Ceiling (in blocks) on how far the utxo-tracker's committed view may lag
// the chain tip before a tracker-fetched UTXO set is refused rather than
// risked (the "stale-utxo trap"). A lagging tracker can
// hand back a UTXO already spent on-chain, or omit one that only just
// confirmed, producing a PSBT the network silently rejects. The tracker's
// own general-purpose readiness signal (SYNCED_THRESHOLD, in
// xchain-utxo-tracker/src/XChainUtxoTracker.js) tolerates 3 blocks of catch-up
// lag; 2 is tighter here on purpose; spending money is a more sensitive
// operation than an average balance/UTXO read, and the tracker is expected to
// trail the tip by a block or two under normal polling cadence, so 2 absorbs
// that without false-positiving on routine operation.
const DEFAULT_MAX_UTXO_TRACKER_LAG_BLOCKS = 2
const DEFAULT_CREATE_TX_DEADLINE_MS = 150000

function buildDeadlineError(deadlineMs, build){
    const claimedInputCount = build.callReservations.length
    return new OperationalError(
        'BUILD_DEADLINE_EXCEEDED',
        `transaction build exceeded its ${deadlineMs} ms deadline after claiming ${claimedInputCount} input(s)`,
        { deadlineMs, claimedInputCount }
    )
}

async function awaitBuildStep(value, deadlineAt, deadlineMs, build){
    const pending = Promise.resolve(value)
    // Attach before the early deadline check so a started step cannot reject unhandled.
    pending.catch(() => {})
    const remainingMs = deadlineAt - Date.now()
    if (remainingMs <= 0) {
        const error = buildDeadlineError(deadlineMs, build)
        build.deadlineController.abort(error)
        throw error
    }
    let timer
    const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const error = buildDeadlineError(deadlineMs, build)
            build.deadlineController.abort(error)
            reject(error)
        }, remainingMs)
    })
    try {
        return await Promise.race([pending, deadline])
    } finally {
        clearTimeout(timer)
    }
}

// The per-instance double-spend bookkeeping a build consults: outpoint
// reservations, recent builds, envelope-cancel owners and reservation tickets.
function initReservationMaps(){
    // scoped outpoint ("txid:vout") -> reservation-expiry epoch ms. Guards
    // create_tx calls from the same client key against selecting the same UTXO
    // and emitting conflicting double-spends. Different client keys are isolated
    // to prevent one caller from reserving another caller's public UTXOs.
    // Engaged for EVERY selection, caller-supplied sets
    // included: the SDK fetches the funding set itself and hands it over as
    // `utxos`, so "caller-supplied" is the mainstream wallet path, not a
    // coin-control opt-in. Treating it as unreserved is how three chained
    // MINTs on BTC testnet4 built the same transaction twice.
    // See RESERVATION_TTL_MS.
    this.outpointReservations = new Map()
    this.reservationCounts = new Map()
    // scoped unsigned txid -> expiry epoch ms of every transaction this process
    // built within RESERVATION_TTL_MS. This per-client second line of defense
    // stops a byte-identical rebuild from being returned as a fresh success.
    this.recentBuilds = new Map()
    // outpoint -> Map(cancel-build owner id -> that build's reservation expiry).
    // A cancel is deterministic from the recovery record, so it must be able to
    // re-take an outpoint its OWN path already holds; an outpoint no cancel
    // owner wrote belongs to another build and blocks it. The owner SET, rather
    // than one expiry stamp, is what makes overlapping cancel builds of a single
    // outpoint distinguishable: the reservation is worth the highest live owner
    // expiry and is dropped only when the last owner lets go, so a failed retry
    // can no longer delete the reservation an earlier outstanding cancel holds.
    // See releaseEnvelopeCancelClaims and maxLiveCancelOwnerExpiry.
    this.envelopeCancelClaims = new Map()
    // reservation ticket id -> the claims ONE successful build kept, with the
    // expiry stamp each of them wrote plus the recent-build record that build
    // registered. This is what makes an explicit release possible without
    // handing callers a way to free somebody else's inputs: the ticket id is
    // unguessable and the per-claim stamp is re-checked at release time, so a
    // caller can only ever drop entries its own build still owns.
    // See releaseReservation.
    this.reservationTickets = new Map()
}

function initBuildState(createTxDeadlineMs){
    const requestedDeadline = Number(createTxDeadlineMs)
    this.createTxDeadlineMs = Number.isFinite(requestedDeadline) && requestedDeadline > 0
        ? requestedDeadline : DEFAULT_CREATE_TX_DEADLINE_MS
    initReservationMaps.call(this)
}




class XChainEncoder {
    constructor(network, nodeUrl, nodePort, nodeUser, nodePassword, utxoTrackerUrl, utxoTrackerPort, maxFeeRateKb=null, maxFeeRateMultiplier=DEFAULT_MAX_FEE_RATE_MULTIPLIER, maxUtxoTrackerLagBlocks=DEFAULT_MAX_UTXO_TRACKER_LAG_BLOCKS, dustAmount=null, trackerProfile=null, createTxDeadlineMs=DEFAULT_CREATE_TX_DEADLINE_MS) {
      this.network = CryptoNetworks.getBitcoinJsNetwork(network)
      // The raw "<coin>-<net>" key. getBitcoinJsNetwork returns only the
      // bitcoinjs params, which carry no chain identity, and the envelope
      // recognition gate needs to know WHICH chain+network it is building for.
      this.networkKey = network
      // Net portion ('mainnet'|'testnet'|'regtest') of the "<fullname>-<network>"
      // key. getBitcoinJsNetwork above already rejected an unknown key, so the
      // suffix here is a valid network name.
      this.consensusNetwork = String(network).slice(String(network).lastIndexOf('-') + 1)
      // Verify the bundled canonical coin files against CONSENSUS_CONFIG_PIN before
      // any consensus-relevant field is read, matching decoder, indexer, hub and
      // utxo-tracker. A null pin (pre-arm) skips; a mismatch on an armed network
      // throws, so a drifted or partially re-vendored bundle halts instead of
      // authoring transactions under divergent params (dustThreshold below, and the
      // supportsSegwit / address-prefix rules every output script is built from).
      // Deliberately not wrapped in try/catch, and deliberately in the constructor:
      // api.js builds the singleton encoder at module load, so a later check would
      // let the HTTP surface bind and serve builds first.
      coins.verifyConsensusPin(this.consensusNetwork)
      this.connector = new BlockchainConnector(nodeUrl, nodePort, nodeUser, nodePassword, this.consensusNetwork,
          CryptoNetworks.getChainGenesisHash(network))
      // Two floors: dustAmount is the pinned consensus threshold (fee-drain caps, burn
      // guard), never a minimum fee; outputFloor bounds every output this encoder authors and is
      // the same threshold raised to the coin relay floor and again to an operator DUST_AMOUNT.
      this.dustAmount = this.network["dustThreshold"]
      const operatorDust = Number(dustAmount)
      this.outputFloor = Math.max(
          this.dustAmount,
          softDustFloorFor(network),
          (Number.isFinite(operatorDust) && operatorDust > 0) ? Math.floor(operatorDust) : 0
      )
      // The relay dust threshold a caller's payment output must reach: the pinned hard
      // threshold (BTC 546, LTC 5460, DOGE 100000). Not the DOGE 0.01 soft limit: wallet
      // native-fee outputs are padded only to the hard threshold, and the smallest fees sit
      // under the soft limit. Nor the operator DUST_AMOUNT, a floor on authored outputs.
      this.paymentOutputFloor = this.dustAmount
      // Maximum fee rate in BTC/byte (null = no cap). Prevents runaway estimates
      // (e.g. regtest feedback loop) from producing fees that the node will reject.
      // MAX_FEE_RATE_KB is in sat/kB, convert to BTC/byte to match feePerBytes units.
      const capKb = Number(maxFeeRateKb)
      // Treat a zero, negative or unparseable cap as no cap: one below zero would
      // clamp every rate, the node's own included, down to a dust-sized fee.
      this.maxFeePerBytes = (Number.isFinite(capKb) && capKb > 0) ? capKb / 1000 / SATOSHI_UNIT : null
      // Relative fee-rate ceiling: caller-supplied fee/feePerKb may not exceed
      // this multiple of the node's current estimate (0/null disables).
      const multiplier = Number(maxFeeRateMultiplier)
      // Keep the default for a negative or unparseable multiplier rather than invert the cap below zero.
      this.maxFeeRateMultiplier = (maxFeeRateMultiplier == null || multiplier === 0) ? null
          : (multiplier > 0 ? multiplier : DEFAULT_MAX_FEE_RATE_MULTIPLIER)
      // See DEFAULT_MAX_UTXO_TRACKER_LAG_BLOCKS above. `undefined`/`null` from an
      // unset or unparseable env var falls through to the class default via the
      // parameter default above (only a literal `undefined` triggers a JS default
      // parameter, so this normalizes `null` the same way).
      this.maxUtxoTrackerLagBlocks = (maxUtxoTrackerLagBlocks == null) ? DEFAULT_MAX_UTXO_TRACKER_LAG_BLOCKS : maxUtxoTrackerLagBlocks
      this.trackerProfile = resolveTrackerProfile(trackerProfile)
      assertRemoteTrackerConfigured(this.trackerProfile, utxoTrackerUrl, utxoTrackerPort)
      this.utxoTrackerConnector = new UtxoTracker(utxoTrackerUrl, utxoTrackerPort, this.trackerProfile, this.maxUtxoTrackerLagBlocks)
      initBuildState.call(this, createTxDeadlineMs)
    }


    async _buildTransaction(deadlineAt, callReservations, utxos, pubkey, customOutputs, data, rawData, fee, replacebyfee,
      encoding, change, p2shHash=null, p2shHex=null, compressedPubKey=null,
      unconfirmed=true, feePerKb=null, dust=null, feeQuote=null, attachPrevTx=false, compress=null,
      options=null){
        // One state object carries this call's arguments and every value a later
        // step reads. Each step takes what it needs from it and writes back what it
        // set, and the steps run in the order the checks and emissions depend on.
        const deadlineController = new AbortController()
        const requestSignal = currentRequestSignal()
        const signal = requestSignal
            ? AbortSignal.any([deadlineController.signal, requestSignal]) : deadlineController.signal
        const build = { callReservations, utxos, pubkey, customOutputs, data, rawData, fee, replacebyfee,
            encoding, change, p2shHash, p2shHex, compressedPubKey,
            unconfirmed, feePerKb, dust, feeQuote, attachPrevTx, compress, options,
            deadlineAt, deadlineController, signal }
        build.deadlineError = () => buildDeadlineError(this.createTxDeadlineMs, build)
        // The steps are generators that yield each node, tracker or payload
        // promise to this loop, so the build suspends only where it waits on a
        // value, once per wait, and runs without a break in between. That is
        // what keeps concurrent builds from interleaving their reservations: a
        // build with nothing to wait on between claiming its first input and
        // finishing selection holds the whole stretch, so a second build over
        // the same address sees every outpoint it took. Awaiting each step as
        // an async function would add a suspension at every step boundary and
        // after every selected input, and two builds would then split one
        // address's outpoints between them and both fail insufficient funds.
        const steps = buildSteps.call(this, build)
        let next = steps.next()
        while (!next.done){
            let settled
            try {
                settled = await awaitBuildStep(next.value, deadlineAt, this.createTxDeadlineMs, build)
            } catch (err) {
                if (err && err.xchainCode === 'BUILD_DEADLINE_EXCEEDED') {
                    steps.return()
                    throw err
                }
                next = steps.throw(err)
                continue
            }
            next = steps.next(settled)
        }
        return next.value
    }

}

// The build's steps in the order the checks and emissions depend on. A step
// that reads the node, the tracker or a payload promise is a generator
// delegated to with yield*, which adds no suspension of its own; every other
// step runs synchronously inside the same stretch.
function* buildSteps(build){
    checkPolicyFlags(build)
    checkPayloadInput.call(this, build)
    yield* resolveFeeRates.call(this, build)
    yield* compressPayload.call(this, build)
    compilePayload.call(this, build)
    classifyPayload.call(this, build)
    chooseEncoding.call(this, build)
    yield* checkEnvelopeEncoding.call(this, build)
    initInputState.call(this, build)
    checkExactInputs.call(this, build)
    yield* gatherUtxos.call(this, build)
    refuseShrunkExactInputs.call(this, build)
    filterAndOrderUtxos.call(this, build)
    bindObfuscationKey.call(this, build)
    prepareDataChunks.call(this, build)
    priceRevealCustomOutputs.call(this, build)
    initEmissionState.call(this, build)
    yield* emitDataOutputs.call(this, build)
    emitCustomOutputs.call(this, build)
    initSelection.call(this, build)
    yield* selectFundingInputs.call(this, build)
    refuseInsufficientRelayFee.call(this, build)
    refuseExcessiveFee.call(this, build)
    yield* upliftForAncestors.call(this, build)
    floorEstimatedFee.call(this, build)
    prefundRevealPackage.call(this, build)
    holdRevealRoom.call(this, build)
    computeChange.call(this, build)
    emitChangeAndPad.call(this, build)
    refuseUnderStrippedFloor.call(this, build)
    refuseExcessiveActualFee.call(this, build)
    yield* sweepP2shReveal.call(this, build)
    buildEnvelopeReveal.call(this, build)
    return finishBuild.call(this, build)
}

Object.assign(XChainEncoder.prototype, require('./XChainEncoder/outpoint_reservations.js'), require('./XChainEncoder/payload_preparation.js'), require('./XChainEncoder/size_estimation.js'), require('./XChainEncoder/envelope_cancel.js'))


// The suggested-rate ceiling is exported so the estimate_fee endpoint quotes the
// same rate createTx would charge; a quote the builder then ignores is worse than
// no quote, because a wallet shows the user a fee that never applies.
// Present only on an encoder that funds the phase-1 P2SH leg with reveal
// headroom; a venue-health check treats its absence as a stale encoder.
XChainEncoder.P2SH_LEG_HEADROOM = true
XChainEncoder.suggestedFeeCeilingPerByte = suggestedFeeCeilingPerByte
XChainEncoder.resolveSuggestedFeePerByte = resolveSuggestedFeePerByte
// Exported so api.js's readiness probe classifies a tracker with the exact same
// rules create_tx refuses one with; see classifyTrackerFreshness.
XChainEncoder.classifyTrackerFreshness = classifyTrackerFreshness
XChainEncoder.suggestedFeeCeilingFloorPerByte = suggestedFeeCeilingFloorPerByte
XChainEncoder.isTestNetworkKey = isTestNetworkKey
XChainEncoder.DEFAULT_SUGGESTED_FEE_MAX_PER_VBYTE = DEFAULT_SUGGESTED_FEE_MAX_PER_VBYTE
XChainEncoder.packageFeeUpliftSatoshis = packageFeeUpliftSatoshis
XChainEncoder.maxCpfpUpliftSat = maxCpfpUpliftSat
XChainEncoder.DEFAULT_MAX_CPFP_UPLIFT_SAT = DEFAULT_MAX_CPFP_UPLIFT_SAT
XChainEncoder.DEFAULT_CREATE_TX_DEADLINE_MS = DEFAULT_CREATE_TX_DEADLINE_MS

module.exports = XChainEncoder
