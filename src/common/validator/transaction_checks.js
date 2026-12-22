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
 **********************************************************************/

const {
    MAX_RAW_TX_HEX_LENGTH,
    RAW_TX_HEX_RE,
    HEX_64_RE,
    MAX_BROADCAST_TX_HEX_LENGTH,
    COMPRESSED_PUBKEY_RE,
    VALID_CREATE_TX_OPTIONS,
    VALID_CREATE_TX_PARAMS,
    VALID_CREATE_ENVELOPE_CANCEL_PARAMS
} = require('./constants')
const {
    validateOptionalBoolean,
    validatePubkey,
    truncateForMessage
} = require('./value_checks')
const {
    validateDataParam,
    validateActionPushDecodability,
    validateActionName,
    validateCombinedDataLength,
    validateEncoding
} = require('./action_data_checks')
const {
    validateFee,
    validateFeePerKb,
    validateDust,
    validateUtxoArray,
    validateCustomOutputs,
    validateFeeQuote
} = require('./fee_and_utxo_checks')
const { ParamTypeError, ParamRangeError } = require('../../build/errors')
const secp = require('tiny-secp256k1')

function assertParamsObject(params) {
    if (typeof params !== 'object' || params === null || Array.isArray(params)) {
        throw new ParamTypeError('Request params must be an object')
    }
    return params
}

function validateCreateTxOptions(options) {
    if (options == null) return null
    if (typeof options !== 'object' || Array.isArray(options)) {
        throw new ParamTypeError('options must be an object')
    }
    for (const key of Object.keys(options)) {
        if (!VALID_CREATE_TX_OPTIONS.has(key)) {
            throw new ParamTypeError(`Unknown options key: "${truncateForMessage(key)}". Valid keys: ${[...VALID_CREATE_TX_OPTIONS].join(', ')}`)
        }
    }
    // Strict booleans matter for exactInputs in particular: the string "false"
    // is truthy and a loose check would spend every outpoint in the caller's set.
    for (const key of ['signerSupportsTapscript', 'exactInputs', 'twoStepEnvelope']) {
        if (options[key] !== undefined) validateOptionalBoolean(options[key], `options.${key}`)
    }
    if (options.envelopeCommitHex !== undefined) {
        if (typeof options.envelopeCommitHex !== 'string' || options.envelopeCommitHex.length === 0) {
            throw new ParamTypeError('options.envelopeCommitHex must be a non-empty signed transaction hex string')
        }
        if (options.envelopeCommitHex.length > MAX_RAW_TX_HEX_LENGTH) {
            throw new ParamTypeError('options.envelopeCommitHex exceeds maximum length (' + MAX_RAW_TX_HEX_LENGTH + ')')
        }
        if (!RAW_TX_HEX_RE.test(options.envelopeCommitHex)) {
            throw new ParamTypeError('options.envelopeCommitHex must be an even-length hex string')
        }
    }
    if (options.envelopeDust !== undefined) {
        if (options.envelopeCommitHex === undefined) {
            throw new ParamTypeError('options.envelopeDust is only valid with options.envelopeCommitHex')
        }
        const envelopeDust = validateDust(options.envelopeDust, 'options.envelopeDust')
        if (envelopeDust === null) {
            throw new ParamTypeError('options.envelopeDust must be a valid integer')
        }
        options.envelopeDust = envelopeDust
    }
    return options
}

function validateP2shParams(p2shHash, p2shHex) {
    const hasHash = (p2shHash != null && p2shHash !== false)
    const hasHex = (p2shHex != null && p2shHex !== false)

    if (!hasHash && !hasHex) return { p2shHash: null, p2shHex: null }
    if (hasHash !== hasHex) {
        throw new ParamTypeError('p2shHash and p2shHex must both be provided or both omitted')
    }
    if (typeof p2shHash !== 'string' || !HEX_64_RE.test(p2shHash)) {
        throw new ParamTypeError('p2shHash must be a 64-character hex string')
    }
    if (typeof p2shHex !== 'string' || p2shHex.length === 0) {
        throw new ParamTypeError('p2shHex must be a non-empty hex string')
    }
    if (p2shHex.length > MAX_RAW_TX_HEX_LENGTH) {
        throw new ParamTypeError('p2shHex exceeds maximum length (' + MAX_RAW_TX_HEX_LENGTH + ')')
    }
    if (!RAW_TX_HEX_RE.test(p2shHex)) {
        throw new ParamTypeError('p2shHex must be an even-length hex string')
    }
    return { p2shHash, p2shHex }
}

// Raw signed-transaction hex for broadcast_tx. The node would reject malformed
// hex anyway; rejecting here sheds obvious garbage before the round-trip and
// returns a -32602 with a precise reason instead of a node parse error.
function validateRawTxHex(txHex) {
    if (typeof txHex !== 'string' || txHex.length === 0) {
        throw new ParamTypeError('tx_hex must be a non-empty hex string')
    }
    if (txHex.length > MAX_BROADCAST_TX_HEX_LENGTH) {
        throw new ParamTypeError('tx_hex exceeds maximum length (' + MAX_BROADCAST_TX_HEX_LENGTH + ')')
    }
    if (!RAW_TX_HEX_RE.test(txHex)) {
        throw new ParamTypeError('tx_hex must be an even-length hex string')
    }
    return txHex
}

// Refuse a key that is not a secp256k1 point (33-byte compressed or 32-byte
// x-only). The hex regexes check shape only, and about half of all x values
// have no point: one lands unspendable in a multisig or fails late in a p2tr tweak.
function assertPubkeyOnCurve(buf, label) {
    const onCurve = buf.length === 32 ? secp.isXOnlyPoint(buf) : secp.isPoint(buf)
    if (!onCurve) throw new ParamTypeError(`${label} is not a valid secp256k1 point`)
}

function validateCompressedPubKey(compressedPubKey) {
    if (compressedPubKey == null) return null
    if (typeof compressedPubKey !== 'string' || !COMPRESSED_PUBKEY_RE.test(compressedPubKey)) {
        throw new ParamTypeError('compressedPubKey must be a 66-character hex string starting with 02 or 03')
    }
    assertPubkeyOnCurve(Buffer.from(compressedPubKey, 'hex'), 'compressedPubKey')
    return compressedPubKey
}

// Shape-only address check (non-empty string, capped at 100 chars). Shared
// core for every address-shaped field: the get_utxos address param,
// validateChange, validatePubkey (params.pubkey is a sender address or a
// compressed pubkey hex), and customOutputs[].address / feeQuote.address.
// Network validity (base58/bech32 decoding) is checked at the encoder entry by
// assertAddressOnNetwork, since this module stays network-agnostic; this
// just sheds obvious garbage (non-strings, empty, oversized) with a
// -32602-mappable TypeError. `label` names the field in the thrown message;
// callers that omit it keep the plain "address ..." wording.
function validateAddress(address, label = 'address') {
    if (typeof address !== 'string' || address.length === 0) {
        throw new ParamTypeError(`${label} must be a non-empty string`)
    }
    if (address.length > 100) {
        throw new ParamTypeError(`${label} exceeds maximum length (100)`)
    }
    return address
}

// Reservation-ticket id for release_inputs: exactly the 16 random bytes
// mintReservationTicket emits, lowercase hex. Shape-checked here so a
// non-string, an oversized blob or a wrong-length id is a precise -32602 rather
// than reaching the encoder, and so the id can never be used as an unbounded
// key into the ticket map.
function validateReservationId(reservationId) {
    if (typeof reservationId !== 'string' || !/^[0-9a-f]{32}$/.test(reservationId)) {
        throw new ParamTypeError('reservationId must be a 32-character lowercase hex string, as returned in create_tx result.reservation.id')
    }
    return reservationId
}

function validateChange(change) {
    if (change == null) return null
    return validateAddress(change)
}


function validateActionFields(params) {
    const data = validateDataParam(params.data, 'data')
    const rawData = validateDataParam(params.rawData, 'rawData')
    // Resolve encoding before the length check so validateCombinedDataLength can
    // apply the per-encoding (OP_RETURN) ceiling pre-compile.
    const encoding = validateEncoding(params.encoding)
    if (data != null || rawData != null) {
        validateCombinedDataLength(data, rawData, encoding)
        validateActionPushDecodability(data, rawData)
        validateActionName(data)
    }
    return { data, rawData, encoding }
}

function validatePaymentFields(params, context) {
    const pubkey = validatePubkey(params.pubkey)
    const fee = validateFee(params.fee)
    const feePerKb = validateFeePerKb(params.feePerKb)
    const dust = validateDust(params.dust)
    const utxos = validateUtxoArray(params.utxos)
    const customOutputs = validateCustomOutputs(params.customOutputs, context && context.paymentOutputFloor)
    const feeQuote = validateFeeQuote(params.feeQuote, context && context.paymentOutputFloor)
    const { p2shHash, p2shHex } = validateP2shParams(params.p2shHash, params.p2shHex)
    const compressedPubKey = validateCompressedPubKey(params.compressedPubKey)
    const change = validateChange(params.change)
    return {
        pubkey, fee, feePerKb, dust, utxos, customOutputs, feeQuote,
        p2shHash, p2shHex, compressedPubKey, change
    }
}

function validateEncodingRequirements(encoding, compressedPubKey, p2shHash, pubkey, options) {
    // MULTISIGN packs the caller's real pubkey as the 3rd fake-multisig pubkey, so it is
    // required. Without it the encoder reaches `Buffer.from(compressedPubKey, 'hex')` with
    // null and throws an opaque deep error; reject up front with a precise reason instead.
    if (encoding === 'MULTISIGN' && compressedPubKey == null) {
        throw new ParamTypeError('compressedPubKey is required for MULTISIGN encoding')
    }

    // The Taproot-envelope leaf ends with <internal x-only pubkey> OP_CHECKSIG
    // and the commit's key-path cancel needs the same key, so the caller's real
    // pubkey is required (pubkey may be a bare address). Mirrors MULTISIGN.
    if (encoding === 'TAPROOT' && compressedPubKey == null) {
        throw new ParamTypeError('compressedPubKey is required for TAPROOT encoding (it becomes the envelope internal key)')
    }

    // TAPROOT is a single-call flow: create_tx returns the {commit, reveal}
    // PSBT pair together, pre-built against the unsigned
    // commit's stable txid. The p2shHash/p2shHex second-call reveal flow is a
    // chunked reveal concept and must not engage here.
    if (encoding === 'TAPROOT' && p2shHash != null) {
        throw new ParamTypeError('TAPROOT encoding does not use the p2shHash reveal flow; one create_tx call returns the commit and reveal PSBTs together')
    }

    if (options && (options.twoStepEnvelope !== undefined || options.envelopeCommitHex !== undefined ||
        options.envelopeDust !== undefined) && encoding !== 'TAPROOT') {
        throw new ParamTypeError('options.twoStepEnvelope, options.envelopeCommitHex and options.envelopeDust are only valid with TAPROOT encoding')
    }

    // docs/openrpc.json marks pubkey required:true. A missing pubkey otherwise
    // reaches bitcoin.address.fromBase58Check(null) and leaks a library
    // "Expected String" as a -32603 internal error. Reject up front with a
    // ParamRangeError, which toRpcError maps to -32602 invalid-params, matching the
    // MULTISIGN/compressedPubKey presence check above.
    if (pubkey == null) {
        throw new ParamRangeError('pubkey is required')
    }
}

function validatePolicyFields(params) {
    // rbf and unconfirmed must be real JSON booleans when explicitly provided.
    // Truthiness coercion here is a policy flip on a money path: Boolean("false")
    // is true, so a stringy-boolean client asking to EXCLUDE mempool coins would
    // silently have them selected (and rbf "false" would arm replace-by-fee).
    // Absent/null params stay undefined (NOT false) and inherit createTransaction's
    // defaults downstream: unconfirmed defaults to true (unconfirmed UTXOs are
    // selectable), rbf defaults to falsy. Do not "fix" the code to force false
    // here, that would silently flip the UTXO-selection policy on a money path.
    const rbf = validateOptionalBoolean(params.rbf, 'rbf')
    const unconfirmed = validateOptionalBoolean(params.unconfirmed, 'unconfirmed')

    // Attach each segwit input's FULL previous transaction alongside
    // its witnessUtxo. Off by default because it costs one node round trip per
    // input plus the prev tx's bytes in every copy of the PSBT, and only a
    // hardware signer needs it: Ledger derives the outpoint it signs from the
    // prev tx it is handed, so a witnessUtxo-only input cannot be signed on a
    // device at all. A synthesized prev tx produces a valid-looking signature
    // over an outpoint that does not exist.
    const attachPrevTx = validateOptionalBoolean(params.attachPrevTx, 'attachPrevTx')

    // Transparent FILE payload compression. TRI-STATE: absent means "use the
    // deployment default" (currently ON), and an explicit true/false is the
    // caller's own choice. An explicit true that
    // cannot be honoured is an error; the default pass just rides raw.
    const compress = validateOptionalBoolean(params.compress, 'compress')

    // Signer capability for AUTO selection. Absent means "cannot sign a
    // tapscript spend", the fail-closed direction: the reveal must be signable
    // before the commit is broadcast, so an unaffirmed signer never gets the
    // envelope. Kept in an options bag rather than as another positional
    // parameter, so the next capability does not grow the signature again.
    const options = validateCreateTxOptions(params.options)

    return { rbf, unconfirmed, attachPrevTx, compress, options }
}

/**
 * Validate and coerce every createTransaction parameter in one pass.
 * @param {object} params - the raw JSON-RPC params object for create_tx.
 * @param {object} [context] - what the serving encoder knows about its coin:
 *   { paymentOutputFloor }, the relay dust threshold every customOutputs value must reach.
 * @returns {object} the same fields, each coerced to its checked form
 *   (amounts to exact integers, hex strings to lowercase, etc).
 * @throws {TypeError} a field is missing, the wrong type, or the wrong shape.
 * @throws {RangeError} a field is the right type but outside its allowed bound.
 */
function validateAll(params, context) {
    // Array.isArray, because typeof [] is 'object': a JSON-RPC call with POSITIONAL
    // params cleared this gate and died 50 lines later on 'pubkey is required',
    // reporting a missing field for what is a shape error. Same guard the
    // object-shaped validators carry (validateCreateTxOptions here; validateUtxoEntry,
    // validateCustomOutput and validateFeeQuote in fee_and_utxo_checks.js).
    assertParamsObject(params)
    // Refuse an unknown top-level param before any field check, so a misspelled
    // money-path setting is named instead of silently falling back to its default.
    for (const key of Object.keys(params)) {
        if (!VALID_CREATE_TX_PARAMS.has(key)) {
            throw new ParamTypeError(`Unknown create_tx param: "${truncateForMessage(key)}". Valid params: ${[...VALID_CREATE_TX_PARAMS].join(', ')}`)
        }
    }

    const { data, rawData, encoding } = validateActionFields(params)
    const {
        pubkey, fee, feePerKb, dust, utxos, customOutputs, feeQuote,
        p2shHash, p2shHex, compressedPubKey, change
    } = validatePaymentFields(params, context)
    const {
        rbf, unconfirmed, attachPrevTx, compress, options
    } = validatePolicyFields(params)
    validateEncodingRequirements(encoding, compressedPubKey, p2shHash, pubkey, options)

    return {
        utxos, pubkey, customOutputs, data, rawData, fee, rbf,
        encoding, change, p2shHash, p2shHex, compressedPubKey,
        unconfirmed, feePerKb, dust, feeQuote, attachPrevTx, compress, options
    }
}

/**
 * Refuse a create_envelope_cancel_tx params bag that is not an object or that
 * carries a key the method does not take, the cancel path's twin of the
 * unknown-param loop in validateAll.
 *
 * @param {object} params The caller's params bag.
 * @throws {ParamTypeError} params is not an object, or names an unknown key.
 */
function validateEnvelopeCancelParamKeys(params) {
    assertParamsObject(params)
    // Refuse an unknown key, so a misspelled money-path setting is named instead of silently defaulting
    for (const key of Object.keys(params)) {
        if (!VALID_CREATE_ENVELOPE_CANCEL_PARAMS.has(key)) {
            throw new ParamTypeError(`Unknown create_envelope_cancel_tx param: "${truncateForMessage(key)}". Valid params: ${[...VALID_CREATE_ENVELOPE_CANCEL_PARAMS].join(', ')}`)
        }
    }
}

module.exports = {
    assertParamsObject,
    validateP2shParams,
    validateRawTxHex,
    validateCompressedPubKey,
    assertPubkeyOnCurve,
    validateAddress,
    validateReservationId,
    validateChange,
    validateCreateTxOptions,
    validateEnvelopeCancelParamKeys,
    validateAll
}
