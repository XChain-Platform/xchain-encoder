'use strict'

const assert = require('node:assert')
const { TrackerReadyWait } = require('../../../src/build/tracker_ready_wait')

const READY = { lag: 0, synced: true, mempool_ready: true }
const UNREADY = { lag: 0, synced: true, mempool_ready: false }

function fakeClock(start = 0) {
    let now = start
    const timers = []
    const flush = async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve()
    }
    return {
        now: () => now,
        setTimer(fn, ms) {
            const timer = { at: now + Math.max(0, ms), fn }
            timers.push(timer)
            return timer
        },
        clearTimer(timer) {
            const index = timers.indexOf(timer)
            if (index >= 0) timers.splice(index, 1)
        },
        async advanceTo(target) {
            for (let turns = 0; turns < 1000; turns++) {
                await flush()
                timers.sort((a, b) => a.at - b.at)
                if (!timers.length || timers[0].at > target) {
                    now = target
                    await flush()
                    if (!timers.some(timer => timer.at <= target)) return
                    continue
                }
                const timer = timers.shift()
                now = timer.at
                timer.fn()
            }
            throw new Error('fake clock did not settle')
        }
    }
}

function fakeWait(statuses, options = {}) {
    let calls = 0
    const clock = options.clock || fakeClock()
    const tracker = {
        profile: 'default',
        maxLagBlocks: 2,
        async getSyncStatus() {
            const status = statuses[Math.min(calls, statuses.length - 1)]
            calls++
            return status
        }
    }
    const wait = new TrackerReadyWait(tracker, {
        ...options,
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer
    })
    return { wait, clock, calls: () => calls }
}

function settled(promise) {
    let value = false
    promise.then(() => { value = true }, () => { value = true })
    return () => value
}

describe('TrackerReadyWait', function () {
    it('continues when the tracker is ready after one retry with a fake clock', async function () {
        const fake = fakeWait([UNREADY, READY])
        const pending = fake.wait.wait()
        await fake.clock.advanceTo(1500)
        assert.deepStrictEqual(await pending, READY)
        assert.strictEqual(fake.calls(), 2)
    })

    it('keeps the current refusal at the six second wall-clock limit', async function () {
        const fake = fakeWait([UNREADY])
        const pending = fake.wait.wait()
        const isSettled = settled(pending)
        await fake.clock.advanceTo(5999)
        assert.strictEqual(isSettled(), false)
        await fake.clock.advanceTo(6000)
        await assert.rejects(() => pending, error => {
            assert.strictEqual(error.xchainCode, 'UTXO_TRACKER_NOT_READY')
            return true
        })
        assert.strictEqual(fake.clock.now(), 6000)
    })

    it('caps a status read that never ends at six seconds', async function () {
        let calls = 0
        const clock = fakeClock()
        const tracker = {
            profile: 'default', maxLagBlocks: 2,
            getSyncStatus() { calls++; return new Promise(() => {}) }
        }
        const wait = new TrackerReadyWait(tracker, {
            now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
        })
        const pending = wait.wait()
        const isSettled = settled(pending)
        await clock.advanceTo(5999)
        assert.strictEqual(isSettled(), false)
        await clock.advanceTo(6000)
        await assert.rejects(() => pending, error => error.code === 'ETIMEDOUT')
        assert.strictEqual(calls, 1)
    })
})

describe('TrackerReadyWait shared limit and caller deadlines', function () {
    it('includes repeated five second status reads in the six second cap', async function () {
        let calls = 0
        const clock = fakeClock()
        const tracker = {
            profile: 'default', maxLagBlocks: 2,
            getSyncStatus() {
                calls++
                return new Promise(resolve => clock.setTimer(() => resolve(UNREADY), 5000))
            }
        }
        const wait = new TrackerReadyWait(tracker, {
            delays: [0], now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
        })
        const pending = wait.wait()
        await clock.advanceTo(6000)
        await assert.rejects(() => pending,
            error => error.xchainCode === 'UTXO_TRACKER_NOT_READY')
        assert.strictEqual(calls, 2)
    })

    it('does not start a shared read for an already expired caller deadline', async function () {
        const clock = fakeClock(100)
        const fake = fakeWait([READY], { clock })
        await assert.rejects(() => fake.wait.wait({ deadlineAt: 99 }),
            error => error.xchainCode === 'BUILD_DEADLINE_EXCEEDED')
        assert.strictEqual(fake.calls(), 0)
    })

    it('expires one caller at its deadline without ending another caller shared wait', async function () {
        const fake = fakeWait([UNREADY, READY])
        const early = fake.wait.wait({ deadlineAt: 1000 })
        const later = fake.wait.wait({ deadlineAt: 4000 })
        await fake.clock.advanceTo(1000)
        await assert.rejects(() => early,
            error => error.xchainCode === 'BUILD_DEADLINE_EXCEEDED')
        await fake.clock.advanceTo(1500)
        assert.deepStrictEqual(await later, READY)
        assert.strictEqual(fake.calls(), 2)
    })
})

describe('TrackerReadyWait changed faults and shared reads', function () {
    it('refuses stale status immediately when the fault changes during the wait', async function () {
        const fake = fakeWait([UNREADY, { lag: 3, synced: true, mempool_ready: false }])
        const pending = fake.wait.wait()
        await fake.clock.advanceTo(1500)
        await assert.rejects(() => pending, error => {
            assert.strictEqual(error.xchainCode, 'UTXO_TRACKER_STALE')
            return true
        })
        assert.strictEqual(fake.calls(), 2)
    })

    it('refuses halted status immediately when the fault changes during the wait', async function () {
        const fake = fakeWait([UNREADY, { ...READY, halted: true }])
        const pending = fake.wait.wait()
        await fake.clock.advanceTo(1500)
        await assert.rejects(() => pending, /tracker is halted/)
        assert.strictEqual(fake.calls(), 2)
    })

    it('shares one hanging read across 200 concurrent callers', async function () {
        let calls = 0
        const clock = fakeClock()
        const tracker = {
            profile: 'default', maxLagBlocks: 2,
            getSyncStatus() { calls++; return new Promise(() => {}) }
        }
        const wait = new TrackerReadyWait(tracker, {
            now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer
        })
        const callers = Array.from({ length: 200 }, () => wait.wait())
        await clock.advanceTo(6000)
        const results = await Promise.allSettled(callers)
        assert.strictEqual(calls, 1)
        assert.ok(results.every(result => result.status === 'rejected' &&
            result.reason.code === 'ETIMEDOUT'))
    })
})
