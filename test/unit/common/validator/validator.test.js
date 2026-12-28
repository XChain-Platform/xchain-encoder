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
 * Unit tests for src/common/validator.js: centralized createTransaction input
 * validation. Every validator returns the coerced value or throws
 * TypeError/RangeError. validateCustomOutput / validateFeeQuote are exercised
 * through their array/validateAll wrappers (not individually exported).
 ********************************************************************/

const assert = require('assert');
const v = require('../../../../src/common/validator.js');

// The secp256k1 generator point, uncompressed.
const UNCOMPRESSED_KEY = '0479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
    '483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8';

describe('Encoder input validator', function () {

    describe('validatePubkey', function () {
        it('passes null/valid through, throws on bad input', function () {
            assert.strictEqual(v.validatePubkey(null), null);
            assert.strictEqual(v.validatePubkey(undefined), null);
            assert.strictEqual(v.validatePubkey('02abcd'), '02abcd');
            assert.throws(() => v.validatePubkey(''), TypeError);
            assert.throws(() => v.validatePubkey(123), TypeError);
            assert.throws(() => v.validatePubkey('x'.repeat(101)), /maximum length/);
        });

        it('refuses an uncompressed key by its form, not as an oversized address', function () {
            // An off-curve 04 key: the form is accepted, so the refusal names the point.
            assert.throws(() => v.validatePubkey('04' + 'a'.repeat(128)),
                (err) => err instanceof TypeError && /not a valid secp256k1 point/.test(err.message) && !/maximum length/.test(err.message));
            const compressed = '02' + 'a'.repeat(64);
            assert.strictEqual(v.validatePubkey(compressed), compressed);
            assert.throws(() => v.validatePubkey('05' + 'a'.repeat(128)), /maximum length/,
                'only the exact uncompressed shape gets the named refusal');
        });

        it('accepts an uncompressed key that is a curve point, in either letter case', function () {
            for (const key of [UNCOMPRESSED_KEY, UNCOMPRESSED_KEY.toUpperCase()]) assert.strictEqual(v.validatePubkey(key), key);
            assert.throws(() => v.validatePubkey(UNCOMPRESSED_KEY + '00'), /maximum length/);
            assert.throws(() => v.validatePubkey(UNCOMPRESSED_KEY.slice(0, -2)), /maximum length/);
        });
    });
});
