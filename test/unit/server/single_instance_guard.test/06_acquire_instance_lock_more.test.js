// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { acquireInstanceLock } = require('../../../../src/server/single_instance_guard')

let dir

function createLockDirectory() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enc-lock-test-'))
}

function removeLockDirectory() {
    fs.rmSync(dir, { recursive: true, force: true })
}

describe('singleInstanceGuard', function () {
    describe('acquireInstanceLock', function () {
        beforeEach(createLockDirectory)
        afterEach(removeLockDirectory)

        it('release does not delete a lock that has changed hands', function () {
            const file = path.join(dir, 'ownership.lock')
            const release = acquireInstanceLock(file)
            // A successor's record at the same path: a pid-reuse break leaves the
            // ruled-stale process alive and still holding a release closure.
            const successor = JSON.stringify({ pid: 999999, cmd: 'node other', token: 'f'.repeat(32) })
            fs.writeFileSync(file, successor)
            release()
            assert.strictEqual(fs.existsSync(file), true,
                'unlinking by path alone is how one owner\'s exit freed another owner\'s lock')
            assert.strictEqual(fs.readFileSync(file, 'utf8'), successor)
        })

        it('records an ownership token, which is what release verifies against', function () {
            const file = path.join(dir, 'token.lock')
            const release = acquireInstanceLock(file)
            const record = JSON.parse(fs.readFileSync(file, 'utf8'))
            assert.match(record.token, /^[0-9a-f]{32}$/)
            release()
            assert.strictEqual(fs.existsSync(file), false)
        })
    })
})
