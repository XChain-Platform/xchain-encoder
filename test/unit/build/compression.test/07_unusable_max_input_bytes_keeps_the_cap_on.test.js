'use strict'

const assert = require('assert')
const compression = require('../../../../src/build/compression')
const { ParamRangeError } = require('../../../../src/build/errors')

const PUBLIC_FILE = 'FILE|0|doc.txt|text/plain|Doc|memo'
const DEFAULT_CAP = 16 * 1024 * 1024

async function expectInputTooLarge(value, length = DEFAULT_CAP + 1) {
    await assert.rejects(
        compression.compressPayloadForAction(PUBLIC_FILE, Buffer.alloc(length), { maxInputBytes: value }),
        (error) => error instanceof ParamRangeError
    )
}

describe('encoder FILE compression unusable maxInputBytes', function () {
    it('keeps the default cap on for unusable values', async function () {
        for (const value of [NaN, Infinity, -1, 0, 1.5, null, {}, 'abc', '', '1e999'])
            await expectInputTooLarge(value)
    })

    it('does not turn null into a zero-byte cap', async function () {
        const result = await compression.compressPayloadForAction(
            PUBLIC_FILE, Buffer.from('compressible '.repeat(100)), { maxInputBytes: null })
        assert.strictEqual(result.compressed, true)
    })

    it('honors numeric and numeric-string custom caps', async function () {
        await expectInputTooLarge(1024, 2048)
        await expectInputTooLarge('1024', 2048)
    })
})
