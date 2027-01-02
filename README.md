<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- Copyright © 2025-2026 Dankest, LLC -->

# XChain Platform Encoder

<p align="center">
  <img src="https://img.shields.io/badge/version-1.0.6-blue" alt="Version">
  <img src="https://img.shields.io/badge/tests-2%2C708%2B%20passing-brightgreen" alt="Tests">
  <img src="https://img.shields.io/badge/node-%3E%3D22-green" alt="Node">
  <img src="https://img.shields.io/badge/license-AGPL--3.0--or--later-blue" alt="License">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/coverage-unit%20%7C%20integration%20%7C%20e2e%20%7C%20boundary%20%7C%20security%20%7C%20fuzz%20%7C%20chaos%20%7C%20mutation%20%7C%20regression%20%7C%20performance%20%7C%20smoke-brightgreen" alt="Coverage">
</p>

PSBT encoding service for the XChain Platform. Takes an ACTION string, a set of UTXOs, and a public key, and returns an unsigned Partially Signed Bitcoin Transaction (PSBT) ready for the caller to sign and broadcast. The encoder is fully stateless: no database, no persistent connections, every call is independent.

## Features

- **Four encoding formats**: OP_RETURN (76B), P2SH (476B), P2WSH (476B), and multisig (~61B/key); auto-selected by payload size
- **AES-128-CTR obfuscation**: derives key and IV from the first input's txid; `XCHN` magic prefix on all payloads
- **Two-transaction P2SH/P2WSH**: automatic tx1 (fund) -> tx2 (spend/reveal) orchestration with marker OP_RETURN
- **UTXO selection**: largest-first selection, duplicate removal, optional unconfirmed filtering, automatic change output
- **Fee estimation**: byte-accurate transaction size estimation per format via `TxSizeEstimator`; the chosen rate is charged down to the node's own relay minimum, and the dust threshold applies to outputs only
- **Fee rate caps**: caller-supplied `fee`/`feePerKb` is capped at `MAX_FEE_RATE_MULTIPLIER` x the node's own fee estimate (default 100x), so a hostile or buggy request cannot drain inputs into miner fee; `MAX_FEE_RATE_KB` adds an optional absolute cap, and a fixed 100x burn backstop holds even when either cap is looser or disabled. The envelope cancel (`create_envelope_cancel_tx`) applies the same caps, and both anchor on the node's relayfee when it has no fee estimate. No cap takes a rate under what the node accepts now, the higher of its relayfee and its mempool minimum: the relative cap and the backstop give way to that minimum, `MAX_FEE_RATE_KB` refuses the build (`NODE_MINIMUM_OVER_FEE_CAP`), and a minimum above the `FEE_ESTIMATE_SANITY_CEILING` is refused as unusable (`NODE_MINIMUM_FEE_UNUSABLE`)
- **Reveal check**: a reveal is checked against the same minimum and refused (`REVEAL_LEGS_INSUFFICIENT`, `ENVELOPE_COMMIT_UNDERFUNDED`) when its commit holds too little, so build the reveal before sending the commit; once the commit is sent, a refused reveal can be built again when the minimum falls. A mainnet envelope commit holds money from its change for a reveal at up to 3 base units per vB, and the reveal pays its own rate and returns the rest. The reveal that comes back with a one-call commit has a fixed fee, so a higher minimum needs a new one (`options.envelopeCommitHex`) or a cancel
- **Input validation**: centralized parameter validation (`validator.js`) with typed errors for all 15 `createTransaction` parameters
- **Multi-chain support**: Bitcoin, Litecoin, and Dogecoin today on mainnet, testnet, and regtest (9 network configs)
- **Replace-By-Fee**: optional RBF signaling via sequence number
- **Custom outputs**: arbitrary address/value outputs (e.g., COINPay native coin payments)
- **Token-gated content support**: encodes gated FILE actions (format 0) with optional `GATE_TICKER`, `ENCRYPTION_METHOD`, `KEY_HASH`, and `GATE_MIN_AMOUNT` fields, plus `BATCH(FILE, MESSAGE)` issuer-publish flows; ciphertext travels as `rawData` via P2WSH alongside the action string
- **JSON-RPC API**: Express server with Helmet security headers, optional API key auth, configurable rate limiting, CORS
- **Single-instance guard**: refuses to boot when `ENCODER_REPLICAS` declares more than one replica, and takes an exclusive PID lockfile against a second local process; one client's consecutive calls must reach the same in-process UTXO reservation, duplicate-refusal, cancel-owner and ticket stores until a shared store exists
- **1330+ tests**: unit, integration, e2e, boundary, security, fuzz, chaos, mutation, regression, performance, smoke

## Documentation

Full encoder documentation is available in the [xchain-documentation](https://github.com/XChain-Platform/xchain-documentation/tree/master/components/encoder) repository:

| Document | Description |
|---|---|
| [README](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/encoder/README.md) | Overview, encoding process, format details, API, testing, configuration |
| [Format Selection](https://github.com/XChain-Platform/xchain-documentation/blob/master/components/encoder/format-selection.md) | Decision guide for encoding formats with size limits and trade-offs |

### Dependency pins

The encoder and SDK intentionally use bitcoinjs-lib 7.0.4, with the encoder's
compatibility patch in `src/build/apply_bufferutils_patch/`. The decoder and
UTXO tracker remain together on 6.1.8 for their BigInt-safe Dogecoin output
reader. See the decoder README for the migration constraint and revisit rules.

## Quick Start

```bash
git clone https://github.com/XChain-Platform/xchain-encoder.git
cd xchain-encoder
npm install
```

Create a `.env` file:

```env
NETWORK=bitcoin-regtest
NODE_URL=127.0.0.1
NODE_PORT=8332
NODE_USER=rpcuser
NODE_PASSWORD=rpcpass
ENCODER_API_PORT=3000
```

Start the encoder:

```bash
npm run api
```

## Configuration

| Variable | Required | Default | Description |
|---|---|---|---|
| `NETWORK` | Yes | (none) | Coin and network (`bitcoin-mainnet`, `dogecoin-testnet`, `litecoin-regtest`, etc.) |
| `NODE_URL` | Yes | (none) | Coin node RPC host (e.g., `127.0.0.1`) |
| `NODE_PORT` | Yes | (none) | Coin node RPC port |
| `NODE_USER` | Yes | (none) | RPC username |
| `NODE_PASSWORD` | Yes | (none) | RPC password |
| `ENCODER_API_PORT` | No | `3000` | JSON-RPC API port |
| `NODE_RPC_TIMEOUT` | No | `30000` | Coin-node RPC call timeout in milliseconds; must be a positive integer, and an empty or invalid value falls back to `30000` with a warning |
| `UTXO_TRACKER_URL` | No | (none) | xchain-utxo-tracker service host |
| `UTXO_TRACKER_API_PORT` | No | (none) | xchain-utxo-tracker service port |
| `UTXO_TRACKER_MAX_LAG_BLOCKS` | No | `2` | Max blocks the utxo-tracker's reported sync lag may be before `create_tx` refuses to select UTXOs from it. `GET /status` publishes the effective value as `tracker_max_lag_blocks`, so a status board can rank lag against the other unready causes without mirroring a constant it cannot see (the tracker's own `SYNCED_THRESHOLD` is looser and is not this gate) |
| `MAX_FEE_RATE_KB` | No | Uncapped | Absolute maximum fee rate in sat/kB |
| `MAX_FEE_RATE_MULTIPLIER` | No | `100` | Caps caller-supplied fee/feePerKb at this multiple of the node's fee estimate (`0` disables this cap). Whatever this and `MAX_FEE_RATE_KB` are set to, a fixed 100x burn backstop still clamps feePerKb and refuses an explicit fee, so a value above `100` loosens nothing past 100x |
| `SUGGESTED_FEE_MAX_PER_VBYTE` | No | `20` on test chains; a rule on Dogecoin mainnet; none elsewhere | Ceiling in base units per vByte on the rate the encoder suggests or picks when the caller names none (`0` disables it). Unset on Dogecoin mainnet, the slow and normal rates stay within 1 and 2 times the node's 12-block estimate while the mempool fits in one block, and the fast rate is the node's own. A rate the caller names is never changed by it |
| `MAX_CPFP_UPLIFT_SAT` | No | `10000000` | Most a transaction spending unconfirmed inputs may add to its fee so the whole mempool package reaches the target rate (`0` disables package-aware sizing). The fixed 100x burn backstop still applies, so raising this value does not lift that limit |
| `FEE_NO_ESTIMATE_RELAY_MULTIPLIER` | No | `10` | Multiple of the node's relay floor charged on a non-mainnet chain when `estimatesmartfee` has no data. Raise it where miners ignore the documented rate (`100` gives 0.1 DOGE/kB). Mainnet is unaffected |
| `DUST_AMOUNT` | No | Coin default | Floor in base units on every value output the encoder authors, including funding legs, data outputs, change, envelope reveal change and padding, P2WSH reveal padding, and envelope cancel sweeps and padding. Only raises the floor: the coin's consensus dust threshold and its relay-policy soft-dust floor (Dogecoin: 0.01 DOGE, below which each output adds the whole limit to the required relay fee) already apply |
| `XCHAIN_COMPRESSION_DEFAULT` | No | Enabled | Deployment default for transparent FILE compression; set `0`, `false`, or `off` to disable |
| `ENCODER_REPLICAS` | No | `1` | Deploy-manifest declared replica count; boot refuses above `1` until the in-process reservation, recent-build, envelope-cancel owner, reservation-ticket, rate-limit and concurrency-gate state is shared |
| `ENCODER_INSTANCE_LOCK_FILE` | No | `<os tmpdir>/xchain-encoder-<ENCODER_API_PORT>.lock` (`default` in place of the port when `ENCODER_API_PORT` is unset) | Same-host PID lockfile taken exclusively at boot, so a second encoder process started on one host fails fast instead of racing UTXO selections. Point intentionally separate deployments (different coins or networks) on one host at different files. It cannot see replicas on other hosts or containers; `ENCODER_REPLICAS` is that declaration |
| `API_KEY` | No | Disabled | API key for `x-api-key` header authentication |
| `ENCODER_RATE_LIMIT_RPM` | No | `60` | Maximum requests per minute per IP |
| `ENCODER_MAX_RPC_BATCH` | No | `20` | Maximum JSON-RPC batch array length per request |
| `ENCODER_MAX_RESERVED_OUTPOINTS_PER_SCOPE` | No | `5000` | Maximum live input reservations held by one client IP, with IPv6 grouped by /56 like the request limiter. The effective limit is also capped at 1/40 of the global table; caller-supplied inputs receive 1/10 of that share, including inputs whose parent transaction is attached from the node. Requests above either share fail with `RESERVATION_LIMIT` |
| `ENCODER_MAX_RESERVATIONS` | No | `200000` | Global live input-reservation cap. Builds above the client, unverified-client, or global share fail with `RESERVATION_LIMIT`; no live reservation is evicted |
| `ENCODER_MAX_PREV_TX_BYTES` | No | `1048576` | Maximum raw bytes in one previous transaction attached to a PSBT input |
| `ENCODER_MAX_PREV_TX_BYTES_PER_BUILD` | No | `8388608` | Cumulative previous-transaction bytes copied into one PSBT, counting the funding transaction once per P2SH reveal leg |
| `ENCODER_MAX_INFLIGHT_PREV_TX_BYTES` | No | `67108864` | Global previous-transaction bytes copied into PSBTs by builds still running; each build's share is released once its PSBT is serialized. Requests above it fail with `PREV_TX_MEMORY_BUSY` |
| `ENCODER_MAX_PREV_TX_BYTES_PER_CLIENT` | No | `16777216` | Share of the previous-transaction budget one client IP may hold across its running builds; above it, `PREV_TX_CLIENT_LIMIT`. `0` disables |
| `ENCODER_MAX_CONCURRENT_PREV_TX_FETCHES` | No | `8` | Previous-transaction node fetches buffered at once, each capped at twelve times `ENCODER_MAX_PREV_TX_BYTES` plus 1 MiB. Extra fetches wait for a slot, served round-robin across client IPs, and fail with `PREV_TX_FETCH_BUSY` only after `NODE_RPC_TIMEOUT`; `0` disables |
| `ENCODER_MAX_PSBT_BYTES` | No | `10485760` | Maximum serialized bytes in each PSBT response field |
| `ENCODER_MAX_PSBT_BYTES_PER_REQUEST` | No | `33554432` | Cumulative serialized PSBT bytes buffered by one HTTP request, including every batch element |
| `ENCODER_MAX_PSBT_BYTES_PER_CLIENT` | No | `33554432` | Serialized PSBT bytes one client IP may hold across its unsent responses; above it, `PSBT_CLIENT_LIMIT`. `0` disables |
| `ENCODER_MAX_INFLIGHT_PSBT_BYTES` | No | `134217728` | Global serialized PSBT bytes held by active HTTP responses. Requests above it fail with `PSBT_MEMORY_BUSY` |
| `ENCODER_RESPONSE_WRITE_TIMEOUT_MS` | No | `30000` | How long a response carrying PSBT bytes may take to drain after it is sent before the connection is closed and its bytes released. `0` disables |
| `ENCODER_MAX_CONCURRENT_REQUESTS` | No | `50` | Global cap on requests served at once across all client IPs; excess gets an immediate 429 + `Retry-After` instead of queueing. `/status` and `/openrpc.json` are exempt, over `GET` or `HEAD`, in any letter case and with or without a trailing slash; `0` disables |
| `ENCODER_MAX_CONCURRENT_PROBES` | No | `16` | Private concurrency reserve for the two exempt probe routes, so healthchecks stay answerable while the cap above sheds without becoming an uncapped bypass; `0` disables |
| `ENCODER_TRUST_PROXY` | No | `loopback, uniquelocal` | Express `trust proxy` setting; controls which hop the per-IP rate limiter keys the client IP on. `false`, a hop count, or an address/CIDR list per the Express docs |
| `ENCODER_MAINNET_PRELAUNCH_OVERRIDE` | No | Unset | On a mainnet encoder, `create_tx` refuses every action outside the consensus validator set before unix time `1798761600` with `-32010` and `data.reason` `MAINNET_PRELAUNCH` (`data.opens_at` carries the time). The set is read by name and format, exactly as the indexer's launch gate reads it: `ANCHOR` formats 0 to 3, `PRICE` format 0, `NODEPROOF` format 0, `ROLLCALL` formats 0 and 1, and the quorum `ATTEST` formats 1, 3, 4, 5 and 6. `PRICE` format 1, `ATTEST` formats 0 and 2, `STAKE`, `UNSTAKE`, `DELEGATE`, `SLASH` and every other action are refused. Set `1`, `true`, `yes` or `on` to lift the prelaunch refusal for every action except new cross-chain `ORDER` and `SWAP` offers, which stay refused with `MAINNET_CROSS_CHAIN_OFFERS_CLOSED` while those offers are closed; read live on every call, any other value leaves the prelaunch refusal in force. Set it only on the foundation's own bootstrap encoder that builds the seed sources' pre-launch actions (the encoder cannot see the pinned seed sources), never on a public encoder. Both refusals are mainnet-only |
| `ENCODER_MAINTENANCE_FILE` | No | `/tmp/xchain-encoder-maintenance.json` | Where the encoder looks for an operator-declared scheduled-maintenance window. `health` and `GET /status` report it as `maintenance` beside the readiness fields, so a status board can tell a planned outage from a fault; it never changes a readiness field or the 503. See [Scheduled maintenance](#scheduled-maintenance) |
| `CORS_ORIGIN` | No | Disabled | Allowed CORS origin(s): `*` for any, one origin, or a comma-separated allowlist matched per-origin (browser wallet shells each send a different origin). A stray `*` inside a list is not a wildcard, so the grant fails closed |

Input reservations are isolated by the client IP resolved through
`ENCODER_TRUST_PROXY`. Calls from the same IP retain the chained-send guard;
calls from another IP cannot hold that client's inputs. Configure the trusted
proxy chain so `req.ip` identifies the actual client rather than a shared proxy.
This is not cross-client double-spend protection: different client keys can each
receive a PSBT spending the same UTXO or build the same transaction. A wallet
that roams, changes IP family, or runs on several hosts must serialize builds
per address if it needs that guarantee.

Build every phase of a two-step envelope or P2WSH reveal with the same
`DUST_AMOUNT`. Changing it between funding and reveal can make the reconstructed
commit value differ or shift value between the reveal fee and its outputs.

## Scheduled maintenance

Planned work takes an encoder's dependencies down. The monthly UTXO-tracker
bootstrap publish stops the tracker, so `GET /status` answers 503 with
`tracker_reachable: false` and a status board has no way to tell that outage
apart from a broken encoder.

Declaring a window fixes the label, not the probe. Write a small JSON file at
`ENCODER_MAINTENANCE_FILE`:

```json
{ "reason": "utxo-tracker bootstrap publish",
  "since": "2026-09-02T02:00:00.000Z",
  "until": "2026-09-02T08:00:00.000Z" }
```

`health` and `GET /status` then carry it as `maintenance` alongside the
readiness fields. What it does **not** do is as important: the readiness
booleans and the 503 are unchanged, so every load balancer and uptime monitor
keyed on them keeps seeing exactly what it saw before.

`since` and `until` are required, and a window whose declared span is longer than 24 hours, already expired,
malformed, or oversized is ignored: a publish that dies without cleaning up
stops excusing the outage at its own declared end time rather than hiding it
indefinitely. A `since` in the future holds the window closed until it opens.
`reason` is optional, bounded, and stripped to printable ASCII.

`xchain-node` writes and removes this file automatically around a bootstrap
publish (`xchain-node/src/services/encoder_maintenance_window.js`); this service
reads it in `src/server/maintenance_window.js`.

## Metrics and log shipping (optional, off by default)

A Prometheus `/metrics` endpoint and a structured log shim ship with this
service and stay inert unless switched on: with no env set, no route is
registered, no timer starts and no socket opens. Turn the endpoint on with
`METRICS_ENABLED=1` (add `METRICS_TOKEN` to gate the scrape on a reachable
box), and ship logs with `LOG_SHIP_ENABLED=1` plus `LOG_SHIP_URL`. Full
variable list and the exported metric names are in
[`src/observability/README.md`](src/observability/README.md).

The module is vendored byte-identically from xchain-hub. Edit it there
and re-run `xchain-hub/bin/sync-observability.sh`; a local edit fails the
parity check CI runs across the vendored copies.

### Shim controls, and the defaults in force

These four names configure the shim itself. The fleet deploy path carries them
into the container: `xchain-node` forwards any of them set in the module config
store or in the deploy host's environment (`ModuleService.resolveObservabilityEnv`),
and the validator compose files name them outright. Nothing is fabricated when
neither source sets one, so these defaults hold on an unconfigured box:

| Variable | Default | Effect |
|---|---|---|
| `LOG_LEVEL` | `info` | Lowest level emitted. `debug` \| `info` \| `warn` \| `error`; an unrecognised value falls back to `info`. |
| `LOG_FORMAT` | `text` | `text` emits `<iso-ts> <level> [<service>] <msg> key=value`; `json` emits one NDJSON record per line. |
| `METRICS_ENABLED` | `false` | Registers the `/metrics` route. The counter registry is built either way, so counters are collected whether or not the route is exposed. |
| `XCHAIN_LOG_PATCH` | `1` | Routes bare `console.*` calls through the shim so they carry the level and service prefix. `0` leaves `console` untouched, which is what the test bootstrap sets. |

## Scripts

| Command | Description |
|---|---|
| `npm run api` | Start the JSON-RPC API server |
| `npm run smoke-test` | Smoke tests (~52 tests, <1s) |
| `npm run test:unit` | Unit tests (1,754 tests) |
| `npm run test:integration` | Integration tests (96 tests) |
| `npm run test:boundary` | Boundary condition tests (~101 tests) |
| `npm run test:security` | Security tests (81 tests) |
| `npm run test:fuzz` | Property-based fuzz tests (6 suites, 6 tests) |
| `npm run test:chaos` | Chaos engineering tests (70 tests) |
| `npm run test:e2e` | End-to-end tests (~158 tests) |
| `npm run test:regression` | Regression tests (384 tests) |
| `npm run mutate` | Full mutation testing via StrykerJS |
| `npm run mutate:quick` | Quick mutation check (XChainEncoder.js only) |
| `npm run bench` | Performance benchmarks |
| `npm run bench:full` | Extended benchmarks with JSON output |
| `npm run bench:soak` | Soak test (sustained load) |
| `npm test` | Unit tests (hermetic, no external services, 1,754 tests) |
| `npm run test:regtest` | Regtest integration tests (requires local bitcoind) |

## Test Suite

| Type | Tests | Description |
|---|---|---|
| Unit | 541 | `XChainEncoder.createTransaction`, `prepareData`, `obfuscate`, `dataToPubkey`, `isSegwitUTXO`, `TxSizeEstimator`, `CryptoNetworks` |
| Integration | 112 | ACTION encoding fidelity, encoding type selection, obfuscation round-trip, UTXO/fee interaction, multi-chain, custom outputs, error handling |
| E2E | ~158 | Full pipeline: API layer, P2SH/P2WSH two-tx orchestration, round-trip encode/decode, multi-chain, edge cases |
| Smoke | ~52 | Module loading, instantiation, network configs, basic PSBT creation, API startup |
| Boundary | ~100 | Payload size limits, chunk boundaries, fee calculation edges, UTXO values, change address, custom outputs, obfuscation |
| Security | 57 | Concurrency/reservation gates, payload-size caps, obfuscation-key handling, input validation |
| Fuzz | 6 | Property-based generative tests over `prepareData`, `dataToPubkey`, `obfuscate` |
| Chaos | 62 | Network failures, input corruption, library monkey-patching, arithmetic edge cases, resource exhaustion, API resilience |
| Mutation | StrykerJS | 896 mutants across `XChainEncoder.js`, `validator.js`, `TxSizeEstimator.js`, `CryptoNetworks.js` |
| Regression | 264 | Curated critical-path suite: encoding types, obfuscation, fee/UTXO, validator, multi-chain, P2SH/P2WSH, ACTION pipeline, API contract |
| Performance | 3 suites | Baseline benchmarks, full benchmarks with JSON, sustained soak tests |
| **Total** | **1330+** | |

---

**Copyright &copy; 2025-2026 Dankest, LLC**

**Based on XChain Platform by Dankest, LLC &ndash; https://dankest.llc**

Licensed under the **GNU Affero General Public License v3.0** (AGPL-3.0-or-later)
with a commercial license available for proprietary use.

You may use, modify, and distribute this material under the terms of the License.
See [LICENSE](./LICENSE.md) and [NOTICE](./NOTICE.md) for full terms.
See the [licensing overview](https://docs.xchain.io/legal/LICENSING.html).
