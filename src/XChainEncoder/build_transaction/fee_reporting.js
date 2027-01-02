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

const { jsonSafeSat } = require('../script_amount_helpers.js')

function returnedInputTotal(build){
    if (build.twoStepSignedCommit) return BigInt(build.twoStepEnvelopeContext.commitValue)
    if (build.p2shHash) return BigInt(build.phaseLegInputSatoshis)
    return BigInt(build.inputSatoshis)
}

function addWarning(result, code, message){
    if (!result.warnings) result.warnings = []
    result.warnings.push({ code, message })
}

function attachFeeReport(build, result){
    if (result.psbt && Array.isArray(result.psbt.txOutputs)){
        const outputs = result.psbt.txOutputs.reduce((sum, output) => sum + BigInt(output.value), 0n)
        const fee = returnedInputTotal(build) - outputs
        if (fee < 0n) throw new Error('Finished transaction outputs exceed its known inputs')
        result.fee = jsonSafeSat(fee)
        if (build.requestedFee != null) result.requestedFee = build.requestedFee
    }

    if (build.ancestorUplift){
        const u = build.ancestorUplift
        const from = build.requestedFee != null ? ` from the requested fee ${build.requestedFee}` : ''
        addWarning(result, 'FEE_RAISED_FOR_ANCESTORS',
            `Fee raised${from} by ${u.applied} of ${u.wanted} wanted base units to carry ` +
            `${u.unconfirmedInputs} unconfirmed input(s) with a ${u.ancestorSize}-byte ancestor ` +
            `package paying ${u.ancestorFeeSat} base units${u.applied < u.wanted ? '; the uplift was clamped' : ''}`)
    }
    if (build.relayFloorRaise){
        const r = build.relayFloorRaise
        addWarning(result, 'FEE_RAISED_TO_RELAY_MINIMUM',
            `Fee raised from ${r.from} to ${r.to} base units, the least a node relays this transaction for`)
    }
    if (build.revealPrefundRaise){
        const r = build.revealPrefundRaise
        addWarning(result, 'REVEAL_PREFUND_RAISED',
            `Reveal prefund raised by ${r.applied} of ${r.wanted} wanted base units so the ` +
            `commit and reveal package can carry its unconfirmed ancestors${r.applied < r.wanted ? '; the prefund was clamped' : ''}`)
    }
}

module.exports = { attachFeeReport }
