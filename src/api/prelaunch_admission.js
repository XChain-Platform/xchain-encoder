/*********************************************************************
 *
 * Copyright (c) 2025-2026 Dankest, LLC
 * Based on XChain Platform by Dankest, LLC - https://dankest.llc
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 ********************************************************************/

'use strict'

const config = require('../common/config')
const { encoderCoin, firstInputSource, commitFunder } = require('../common/prelaunch_input_source')
const { awaitTierByDeadline } = require('./tier_deadline')

// Judge a build by the address input 0 spends; only when that is refused, judge a reveal by its commit's
// funder. A funder that cannot be resolved before the build deadline leaves the refusal standing.
async function assertPrelaunchAdmitted (encoder, params, psbt, deadlineAt) {
    const coin = encoderCoin(encoder)
    try {
        config.assertNotMainnetPrelaunch(encoder, params, firstInputSource(psbt, encoder), coin)
    } catch (refusal) {
        const funder = await awaitTierByDeadline(commitFunder(psbt, encoder, params), deadlineAt,
            encoder.createTxDeadlineMs).catch(() => null)
        if (funder === null) throw refusal
        config.assertNotMainnetPrelaunch(encoder, params, funder, coin)
    }
}

module.exports = { assertPrelaunchAdmitted }
