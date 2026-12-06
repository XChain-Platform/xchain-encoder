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
 *********************************************************************/

'use strict'

const assert = require('assert')
const compression = require('../../../../src/build/compression')

const PUBLIC_FILE = 'FILE|0|doc.txt|text/plain|Doc|memo'
const payload = Buffer.alloc(200000, 0x20)
const ordinary = Buffer.from('ordinary payload '.repeat(100))

describe('encoder FILE compression unusable maxRatio', function () {
    for (const [name, value] of [
        ['NaN', NaN],
        ['Infinity', Infinity],
        ['a non-numeric string', 'abc'],
        ['an object', {}]
    ]) {
        it(`keeps the emit-time ratio guard on for ${name}`, async function () {
            const result = await compression.compressPayloadForAction(
                PUBLIC_FILE, payload, { maxRatio: value })
            assert.strictEqual(result.compressed, false)
            assert.strictEqual(result.reason, 'ratio-guard')
            assert.strictEqual(result.data, PUBLIC_FILE)
        })
    }

    it('preserves a zero ratio as a strict caller limit', async function () {
        const defaultResult = await compression.compressPayloadForAction(PUBLIC_FILE, ordinary)
        assert.strictEqual(defaultResult.compressed, true)

        const result = await compression.compressPayloadForAction(
            PUBLIC_FILE, ordinary, { maxRatio: 0 })
        assert.strictEqual(result.compressed, false)
        assert.strictEqual(result.reason, 'ratio-guard')
    })
})
