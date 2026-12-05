// Copyright © 2025-2026 Dankest, LLC
// Based on XChain Platform by Dankest, LLC - https://dankest.llc
//
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This file is part of XChain Platform. Licensed under the GNU Affero
// General Public License v3.0 or later; see LICENSE.md. A commercial
// license (without AGPL source-disclosure terms) is available -
// contact legal@dankest.llc.

'use strict'

const assert = require('assert')
const http = require('node:http')
const { EventEmitter } = require('node:events')
const {
  clientKeyFromIp, currentReservationScope, requestResourceScope, reservePrevTxBytes, reservePsbtBytes,
  resourceUsage, runWithRequestResources, withBuildResources
} = require('../../../src/server/request_resources')

async function withEnv (values, fn) {
  const previous = {}
  for (const [name, value] of Object.entries(values)) {
    previous[name] = process.env[name]
    process.env[name] = value
  }
  try {
    return await fn()
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function busy (code) {
  return (err) => err.operational === true && err.xchainCode === code
}

function assertPoolsEmpty () {
  assert.deepStrictEqual(resourceUsage(), { prevTxBytes: 0, psbtBytes: 0 })
}

describe('request resource budgets', function () {
  afterEach(assertPoolsEmpty)

  it('binds the reservation scope and refuses an in-flight byte overrun', async () => {
    await runWithRequestResources({ reservationScope: 'ip:client-a' }, async () => {
      assert.strictEqual(currentReservationScope(), 'ip:client-a')
      await withBuildResources(async () => {
        reservePrevTxBytes(8, 10)
        assert.throws(() => reservePrevTxBytes(3, 10), busy('PREV_TX_MEMORY_BUSY'))
      })
    })
    await runWithRequestResources({ reservationScope: 'ip:client-b' }, async () => {
      await withBuildResources(async () => reservePrevTxBytes(10, 10))
    })
  })

  it('derives an HTTP request scope from the resolved client IP', () => {
    const response = new EventEmitter()
    let observed
    requestResourceScope({ ip: '203.0.113.9' }, response, () => {
      observed = currentReservationScope()
      response.emit('finish')
    })
    assert.strictEqual(observed, 'ip:203.0.113.9')
  })

  it('groups IPv6 request scopes by the limiter IPv6 subnet', () => {
    assert.strictEqual(
      clientKeyFromIp('2001:db8:1234:5678::1'),
      clientKeyFromIp('2001:db8:1234:56ff::2')
    )
    assert.notStrictEqual(
      clientKeyFromIp('2001:db8:1234:56ff::2'),
      clientKeyFromIp('2001:db8:1234:5700::1')
    )
  })

  it('releases a build lease when the build settles, including when it throws', async () => {
    await runWithRequestResources({ reservationScope: 'ip:client-a' }, async () => {
      await withBuildResources(async () => {
        reservePrevTxBytes(6, 10)
        assert.strictEqual(resourceUsage().prevTxBytes, 6)
      })
      assert.strictEqual(resourceUsage().prevTxBytes, 0)
      await assert.rejects(withBuildResources(async () => {
        reservePrevTxBytes(6, 10)
        throw new Error('build failed')
      }), /build failed/)
      assert.strictEqual(resourceUsage().prevTxBytes, 0)
    })
  })
})

describe('request resource client shares', function () {
  afterEach(assertPoolsEmpty)

  it('holds one client to its share of the previous-transaction pool', async () => {
    await withEnv({ ENCODER_MAX_PREV_TX_BYTES_PER_CLIENT: '10' }, async () => {
      await runWithRequestResources({ reservationScope: 'ip:client-a' }, async () => {
        await withBuildResources(async () => {
          reservePrevTxBytes(8, 100)
          await withBuildResources(async () => {
            assert.throws(() => reservePrevTxBytes(3, 100), busy('PREV_TX_CLIENT_LIMIT'))
          })
          await runWithRequestResources({ reservationScope: 'ip:client-b' }, async () => {
            await withBuildResources(async () => reservePrevTxBytes(10, 100))
          })
        })
      })
    })
  })

  it('holds one client to its share of the PSBT response pool', async () => {
    await withEnv({ ENCODER_MAX_PSBT_BYTES_PER_CLIENT: '10' }, async () => {
      await runWithRequestResources({ reservationScope: 'ip:client-a' }, async () => {
        reservePsbtBytes(8, 0, 100)
        await runWithRequestResources({ reservationScope: 'ip:client-a' }, async () => {
          assert.throws(() => reservePsbtBytes(3, 0, 100), busy('PSBT_CLIENT_LIMIT'))
        })
        await runWithRequestResources({ reservationScope: 'ip:client-b' }, async () => {
          reservePsbtBytes(10, 0, 100)
        })
      })
    })
  })
})

describe('request resource release', function () {
  afterEach(assertPoolsEmpty)

  it('keeps capping PSBT bytes for a build still running after its client hung up', async () => {
    const response = new EventEmitter()
    let build
    requestResourceScope({ ip: '203.0.113.9' }, response, () => {
      build = withBuildResources(async () => {
        response.emit('close')
        reservePsbtBytes(8, 12, 100)
        assert.throws(() => reservePsbtBytes(8, 12, 100), busy('PSBT_RESPONSE_LIMIT'))
        await new Promise((resolve) => setImmediate(resolve))
        assert.strictEqual(resourceUsage().psbtBytes, 8, 'held until the build settles')
      })
    })
    await build
    assert.strictEqual(resourceUsage().psbtBytes, 0)
  })

  it('refuses a PSBT charge outside build work once the connection ended', () => {
    const response = new EventEmitter()
    requestResourceScope({ ip: '203.0.113.9' }, response, () => {
      response.emit('close')
      assert.throws(() => reservePsbtBytes(8, 0, 100), busy('REQUEST_CLOSED'))
    })
  })

  it('closes a response that does not drain within the write deadline', async () => {
    await withEnv({ ENCODER_RESPONSE_WRITE_TIMEOUT_MS: '200' }, async () => {
      const server = http.createServer((req, res) => requestResourceScope(req, res, () => {
        reservePsbtBytes(64, 0, 0)
        res.end(Buffer.alloc(32 * 1024 * 1024))
      }))
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      let serverClosed
      const closed = new Promise((resolve) => { serverClosed = resolve })
      server.on('connection', (socket) => socket.on('close', serverClosed))
      const client = http.get({ host: '127.0.0.1', port: server.address().port, path: '/' }, (res) => {
        res.pause()
        res.on('error', () => {})
      })
      client.on('error', () => {})
      try {
        await new Promise((resolve) => setTimeout(resolve, 50))
        assert.strictEqual(resourceUsage().psbtBytes, 64, 'the unread response still holds its bytes')
        await closed
        assert.strictEqual(resourceUsage().psbtBytes, 0)
      } finally {
        if (client) client.destroy()
        await new Promise((resolve) => server.close(resolve))
      }
    })
  })
})
