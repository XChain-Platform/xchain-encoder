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

const bitcoin = require('bitcoinjs-lib')

const LITECOIN_HOGEX_FLAG = 0x08
const LITECOIN_MWEB_SEGWIT_FLAG = 0x09

// Keep this standalone reader aligned with the MWEB transaction reader in
// xchain-decoder/src/chain/XChainBlockDecoder.js.

function shortError(what) {
    return new Error('MWEB tx parse: buffer too short for ' + what)
}

function skipBytes(buf, offset, count, what) {
    if (count > buf.length - offset) throw shortError(what)
    return offset + count
}

function readCompactSize(buf, offset, what) {
    if (offset >= buf.length) throw shortError(what)
    const first = buf[offset]
    if (first < 0xFD) return { value: first, end: offset + 1 }
    const width = first === 0xFD ? 2 : first === 0xFE ? 4 : 8
    const end = skipBytes(buf, offset + 1, width, what)
    if (width === 2) return { value: buf.readUInt16LE(offset + 1), end }
    if (width === 4) return { value: buf.readUInt32LE(offset + 1), end }
    const value = buf.readBigUInt64LE(offset + 1)
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('MWEB tx parse: ' + what + ' exceeds Number.MAX_SAFE_INTEGER')
    }
    return { value: Number(value), end }
}

function skipVarBytes(buf, offset, what) {
    const length = readCompactSize(buf, offset, what)
    return skipBytes(buf, length.end, length.value, what)
}

function skipInputsAndOutputs(buf, offset) {
    const inputs = readCompactSize(buf, offset, 'input count')
    offset = inputs.end
    for (let i = 0; i < inputs.value; i++) {
        offset = skipBytes(buf, offset, 36, 'input prevout')
        offset = skipVarBytes(buf, offset, 'input script')
        offset = skipBytes(buf, offset, 4, 'input sequence')
    }
    const outputsStart = offset
    const outputs = readCompactSize(buf, offset, 'output count')
    offset = outputs.end
    for (let i = 0; i < outputs.value; i++) {
        offset = skipBytes(buf, offset, 8, 'output value')
        offset = skipVarBytes(buf, offset, 'output script')
    }
    return { end: offset, outputsStart, inputCount: inputs.value }
}

function skipWitness(buf, offset, inputCount) {
    for (let i = 0; i < inputCount; i++) {
        const items = readCompactSize(buf, offset, 'witness item count')
        offset = items.end
        for (let j = 0; j < items.value; j++) offset = skipVarBytes(buf, offset, 'witness item')
    }
    return offset
}

function hasMwebFlag(buf, offset = 0) {
    if (buf.length - offset < 6) return false
    const version = buf.readUInt32LE(offset)
    const flag = buf[offset + 5]
    return (version === 1 || version === 2) && buf[offset + 4] === 0x00 &&
        (flag === LITECOIN_HOGEX_FLAG || flag === LITECOIN_MWEB_SEGWIT_FLAG)
}

function buildInputlessTransaction(buf, start, outputsStart, lockTimeAt) {
    const tx = new bitcoin.Transaction()
    tx.version = buf.readInt32LE(start)
    const outputs = readCompactSize(buf, outputsStart, 'output count')
    let offset = outputs.end
    for (let i = 0; i < outputs.value; i++) {
        const value = buf.readBigUInt64LE(offset)
        const script = readCompactSize(buf, offset + 8, 'output script')
        offset = script.end + script.value
        tx.outs.push({ script: Buffer.from(buf.subarray(script.end, offset)), value })
    }
    tx.locktime = buf.readUInt32LE(lockTimeAt)
    return tx
}

function readMwebFlaggedTransaction(buf, start = 0) {
    const withWitness = (buf[start + 5] & 1) === 1
    const parts = skipInputsAndOutputs(buf, start + 6)
    const witnessEnd = withWitness ? skipWitness(buf, parts.end, parts.inputCount) : parts.end
    let lockTimeAt = skipBytes(buf, witnessEnd, 1, 'MWEB tag')
    if (buf[witnessEnd] !== 0x00) {
        if (buf.length - 4 < lockTimeAt) throw shortError('locktime')
        lockTimeAt = buf.length - 4
    }
    const end = skipBytes(buf, lockTimeAt, 4, 'locktime')
    if (parts.inputCount === 0) {
        return { tx: buildInputlessTransaction(buf, start, parts.outputsStart, lockTimeAt), consumed: end - start }
    }
    const plain = Buffer.concat([
        buf.subarray(start, start + 4),
        Buffer.from(withWitness ? [0x00, 0x01] : []),
        buf.subarray(start + 6, witnessEnd),
        buf.subarray(lockTimeAt, end),
    ])
    return { tx: bitcoin.Transaction.fromBuffer(plain), consumed: end - start }
}

function parsePreviousTransaction(hex, wireFormat, expectedTxid) {
    if (typeof hex !== 'string' || hex.length === 0 || (hex.length % 2) !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
        throw new Error('previous transaction is not hexadecimal')
    }
    const bytes = Buffer.from(hex, 'hex')
    if (wireFormat !== 'mweb' || !hasMwebFlag(bytes)) {
        const tx = bitcoin.Transaction.fromBuffer(bytes)
        if (tx.ins.length === 0) throw new Error('previous transaction has no transparent inputs')
        return { tx, bytes }
    }
    const parsed = readMwebFlaggedTransaction(bytes)
    if (parsed.consumed !== bytes.length) throw new Error('previous transaction has trailing bytes')
    if (parsed.tx.ins.length === 0) throw new Error('previous transaction has no transparent inputs')
    if (parsed.tx.getId() !== expectedTxid) throw new Error('previous transaction id does not match')
    return { tx: parsed.tx, bytes: parsed.tx.toBuffer() }
}

module.exports = { hasMwebFlag, readMwebFlaggedTransaction, parsePreviousTransaction }
