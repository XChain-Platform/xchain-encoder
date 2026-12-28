'use strict'

const { OperationalError } = require('./errors')
const { callerSafeError, knownTrackerReason, trackerBlockCount } = require('../common/error_sanitize')
const { classifyRemoteSync, isRemoteProfile } = require('../XChainEncoder/trackerless_profile')

const RETRY_DELAYS_MS = Object.freeze([1500, 1500, 1500, 1500])
const WAIT_LIMIT_MS = 6000

function abortReason(signal) {
    return signal.reason || new OperationalError('REQUEST_CLOSED', 'The request ended while waiting for the UTXO tracker')
}

function sleep(ms, signal, setTimer = setTimeout, clearTimer = clearTimeout) {
    return new Promise((resolve, reject) => {
        if (signal.aborted) return reject(abortReason(signal))
        const timer = setTimer(done, ms)
        function done() {
            signal.removeEventListener('abort', aborted)
            resolve()
        }
        function aborted() {
            clearTimer(timer)
            reject(abortReason(signal))
        }
        signal.addEventListener('abort', aborted, { once: true })
    })
}

function operationalRefusal(verdict) {
    return new OperationalError(verdict.code, verdict.message, verdict.details || undefined)
}

function defaultProfileRefusal(tracker, status) {
    const lag = status.lag
    if (lag === null || typeof lag === 'undefined') {
        return callerSafeError('utxo-tracker has not indexed any blocks yet; refusing to fetch UTXOs')
    }
    if (status.halted === true) {
        return callerSafeError(`utxo-tracker is halted (${knownTrackerReason(status.halt_reason) || 'unrecoverable reorg'}); refusing to fetch UTXOs`)
    }
    if (lag < 0) {
        return callerSafeError(`utxo-tracker is ${trackerBlockCount(-lag)} blocks ahead of the node (node reset or reorged below its tip); refusing to fetch UTXOs`)
    }
    if (!status.synced) {
        return callerSafeError(`utxo-tracker is lagging by ${trackerBlockCount(lag)} blocks; refusing to fetch UTXOs`)
    }
    const bounded = classifyRemoteSync(tracker.profile, status, tracker.maxLagBlocks)
    if (bounded?.code === 'UTXO_TRACKER_STALE') return operationalRefusal(bounded)
    if (status.mempool_ready === false) {
        return new OperationalError('UTXO_TRACKER_NOT_READY',
            'utxo-tracker has not reconverged its mempool yet, so an already-spent confirmed output cannot be filtered; refusing to fetch UTXOs')
    }
    return null
}

function trackerRefusal(tracker, status) {
    if (!isRemoteProfile(tracker.profile)) return defaultProfileRefusal(tracker, status)
    const verdict = classifyRemoteSync(tracker.profile, status, tracker.maxLagBlocks)
    return verdict ? operationalRefusal(verdict) : null
}

function deadlineError(options) {
    if (options.signal?.aborted) return abortReason(options.signal)
    if (typeof options.deadlineError === 'function') return options.deadlineError()
    return new OperationalError('BUILD_DEADLINE_EXCEEDED',
        'transaction build deadline elapsed while waiting for the UTXO tracker')
}

function raceCaller(promise, options, clock) {
    const hasDeadline = Number.isFinite(options.deadlineAt)
    if (options.signal?.aborted) return Promise.reject(abortReason(options.signal))
    if (hasDeadline && options.deadlineAt <= clock.now()) return Promise.reject(deadlineError(options))
    if (!options.signal && !hasDeadline) return promise
    return new Promise((resolve, reject) => {
        let timer
        const cleanup = () => {
            if (options.signal) options.signal.removeEventListener('abort', aborted)
            if (timer) clock.clearTimer(timer)
        }
        const aborted = () => { cleanup(); reject(abortReason(options.signal)) }
        const expired = () => { cleanup(); reject(deadlineError(options)) }
        if (options.signal) options.signal.addEventListener('abort', aborted, { once: true })
        if (hasDeadline) timer = clock.setTimer(expired, options.deadlineAt - clock.now())
        promise.then(
            value => { cleanup(); resolve(value) },
            error => { cleanup(); reject(error) }
        )
    })
}

function waitTimeoutError(active) {
    if (active.lastRefusal) return active.lastRefusal
    const error = new Error('UTXO tracker readiness check timed out')
    error.code = 'ETIMEDOUT'
    return error
}

class TrackerReadyWait {
    constructor(tracker, options = {}) {
        this.tracker = tracker
        this.delays = options.delays || RETRY_DELAYS_MS
        this.limitMs = options.limitMs || WAIT_LIMIT_MS
        this.clock = {
            now: options.now || Date.now,
            setTimer: options.setTimer || setTimeout,
            clearTimer: options.clearTimer || clearTimeout
        }
        this.sleep = options.sleep || ((ms, signal) => sleep(ms, signal,
            this.clock.setTimer, this.clock.clearTimer))
        this.active = null
    }

    start() {
        const controller = new AbortController()
        const active = { controller, waiters: 0, lastRefusal: null, promise: null }
        this.active = active
        active.promise = this.run(active)
        const clear = () => { if (this.active === active) this.active = null }
        active.promise.then(clear, clear)
        return active
    }

    async run(active) {
        let timer
        const expired = new Promise((_, reject) => {
            timer = this.clock.setTimer(() => {
                const error = waitTimeoutError(active)
                reject(error)
                active.controller.abort(error)
            }, this.limitMs)
        })
        const polling = this.poll(active)
        polling.catch(() => {})
        try {
            return await Promise.race([polling, expired])
        } finally {
            this.clock.clearTimer(timer)
        }
    }

    async poll(active) {
        const signal = active.controller.signal
        let status = await this.tracker.getSyncStatus({ signal })
        let refusal = trackerRefusal(this.tracker, status)
        if (!refusal) return { status, waited: false }
        if (refusal.xchainCode !== 'UTXO_TRACKER_NOT_READY') throw refusal
        active.lastRefusal = refusal
        for (const delay of this.delays) {
            await this.sleep(delay, signal)
            status = await this.tracker.getSyncStatus({ signal })
            refusal = trackerRefusal(this.tracker, status)
            if (!refusal) return { status, waited: true }
            if (refusal.xchainCode !== 'UTXO_TRACKER_NOT_READY') throw refusal
            active.lastRefusal = refusal
        }
        throw refusal
    }

    async wait(options = {}) {
        if (options.signal?.aborted || (Number.isFinite(options.deadlineAt) &&
            options.deadlineAt <= this.clock.now())) {
            throw deadlineError(options)
        }
        const active = this.active || this.start()
        active.waiters++
        try {
            const result = await raceCaller(active.promise, options, this.clock)
            if (result.waited && options.waitState) options.waitState.didWait = true
            return result.status
        } finally {
            active.waiters--
            if (active.waiters === 0 && this.active === active) active.controller.abort()
        }
    }
}

module.exports = { RETRY_DELAYS_MS, WAIT_LIMIT_MS, TrackerReadyWait, trackerRefusal }
