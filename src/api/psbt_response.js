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
 *
 * XChain Encoder - Bounded PSBT Responses
 *
 ********************************************************************/

'use strict'

const config = require('../common/config')
const { ParamRangeError } = require('../build/errors')
const { reservePsbtBytes } = require('../server/request_resources')

const DEFAULT_MAX_PSBT_BYTES = 10 * 1024 * 1024
const DEFAULT_MAX_PSBT_BYTES_PER_REQUEST = 32 * 1024 * 1024
const DEFAULT_MAX_INFLIGHT_PSBT_BYTES = 128 * 1024 * 1024

function maxPsbtBytes () {
    const configured = Number(config.ENCODER_MAX_PSBT_BYTES)
    return Number.isFinite(configured) && configured > 0
        ? Math.floor(configured)
        : DEFAULT_MAX_PSBT_BYTES
}

function positiveLimit (raw, fallback) {
    const configured = Number(raw)
    return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : fallback
}

function psbtToBoundedHex (psbt, fieldName) {
    const limit = maxPsbtBytes()
    const bytes = typeof psbt.toBuffer === 'function' ? psbt.toBuffer() : null
    const hex = bytes ? null : psbt.toHex()
    const byteLength = bytes ? bytes.length : Math.ceil(hex.length / 2)
    if (byteLength > limit) {
        throw new ParamRangeError(
            `${fieldName} exceeds the PSBT byte budget (${byteLength} bytes, maximum ${limit}); split the spend`
        )
    }
    reservePsbtBytes(
        byteLength,
        positiveLimit(config.ENCODER_MAX_PSBT_BYTES_PER_REQUEST, DEFAULT_MAX_PSBT_BYTES_PER_REQUEST),
        positiveLimit(config.ENCODER_MAX_INFLIGHT_PSBT_BYTES, DEFAULT_MAX_INFLIGHT_PSBT_BYTES)
    )
    return bytes ? bytes.toString('hex') : hex
}

module.exports = { psbtToBoundedHex }
