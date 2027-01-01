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
 * This file prices the least fee a node relays a built transaction for
 *
 ********************************************************************/

const bitcoin = require('bitcoinjs-lib')
const { SATOSHI_UNIT } = require('../constants.js')
const { feeForVsize } = require('../fee_policy.js')
const { matchingLegacyRedeemScript } = require('./legacy_p2sh.js')

// Node policy charges 20 bytes per signature operation weighted four times, so 5 for a
// witness one. A bare multisig output counts 20 operations whatever its key count.
const SIGOP_BYTES = 20
const WITNESS_SIGOP_BYTES = 5
const BARE_MULTISIG_SIGOPS = 20

// The least fee, in base units, a node relays `vsize` bytes for at its own relayfee.
// Rounded up, so a fee at the minimum never lands a unit under it.
function minimumRelayFee(vsize, relayFeePerKb){
    const relayFeeBaseUnitsPerKb = Math.round(relayFeePerKb * SATOSHI_UNIT)
    return Math.ceil(vsize * relayFeeBaseUnitsPerKb / 1000)
}

// The fee a reveal of `size` asks for at this call's rate, never under the relay minimum,
// as the funding side prices it.
function revealRateFee(size, feePerBytes, relayFeePerKb){
    return Math.max(feeForVsize(size, feePerBytes, SATOSHI_UNIT), minimumRelayFee(size, relayFeePerKb))
}

// A script whose whole body is OP_m <keys> OP_n OP_CHECKMULTISIG.
function isMultisig(script){
    const { OP_1, OP_16, OP_CHECKMULTISIG } = bitcoin.opcodes
    return script.length > 36 && script[0] >= OP_1 && script[0] <= OP_16 &&
        script[script.length - 1] === OP_CHECKMULTISIG
}

// The signature-operation bytes one input adds: a P2SH multisig spend counts every key,
// and any single-key input counts at most one witness operation.
function inputSigopBytes(utxo){
    const script = matchingLegacyRedeemScript(utxo)
    if (!script || !isMultisig(script)) return WITNESS_SIGOP_BYTES
    return (script[script.length - 2] - bitcoin.opcodes.OP_1 + 1) * SIGOP_BYTES
}

// The size a node charges a single-transaction build for. Only a bare multisig output
// carries enough signature operations to outweigh the transaction's own bytes.
function relayCountedSize(build, estimatedTxSize){
    if (!build.psbt) return estimatedTxSize
    const scripts = build.psbt.txOutputs.map(output => output.script)
    const multisigs = scripts.filter(isMultisig).length
    if (multisigs === 0) return estimatedTxSize
    // The change is still to come, so it counts as a P2PKH output.
    const keyHashes = scripts.filter(script => script[0] === bitcoin.opcodes.OP_DUP).length + 1
    return Math.max(estimatedTxSize,
        (multisigs * BARE_MULTISIG_SIGOPS + keyHashes) * SIGOP_BYTES + (build.inputSigopBytes || 0))
}

// The floor under a single-transaction build's fee: what a node relays it for, plus the
// soft-dust surcharge the same node adds on top.
function relayFeeFloor(build, estimatedTxSize){
    return minimumRelayFee(relayCountedSize(build, estimatedTxSize), build.relayFeePerKb) +
        (build.softDustSurcharge || 0)
}

module.exports = { minimumRelayFee, revealRateFee, inputSigopBytes, relayFeeFloor }
