// Copyright © 2025–2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC – https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

const fs = require('fs')

// Read a live process command line when the platform exposes one.
function describePid(pid) {
  try {
    const raw = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8')
    const cmd = raw.replace(/\0+$/, '').split('\0').join(' ').trim()
    return cmd === '' ? null : cmd
  } catch (err) {
    return null
  }
}

// Return a stable identity even when the current process cannot be described.
function selfDescription() {
  return describePid(process.pid) || [process.argv0].concat(process.argv.slice(1)).join(' ')
}

module.exports = { describePid, selfDescription }
