# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- The `FEE_RAISED_TO_DUST_FLOOR` warning is replaced by `FEE_RAISED_TO_RELAY_MINIMUM`.

### Fixed

- Keep the slow and normal Dogecoin fee suggestions near what confirms while blocks have room.
- Keep a mainnet reveal signable when the fee rate rises after its commit and the node still takes what was set aside.
- Never suggest or build a rate under the minimum of a full node mempool.
- Refuse a build when a fee cap or an absurd node minimum leaves no rate the node would take.
- Check a reveal against the current node minimum and refuse one its commit cannot pay for.
- Suggest a default rate when a mainnet node has no fee estimate yet.
- A transaction pays the chosen fee rate down to the node's relay minimum instead of at least the coin's dust threshold.
- A two-step envelope commit holds enough for a reveal built after a modest rise of the node minimum, and the reveal returns what it does not need.
- A build or envelope cancel that names no fee rate pays at least the fast suggestion.
- A one-call envelope commit holds the same money for a rebuilt reveal or a cancel, and its reveal returns it.
- A MULTISIGN build pays for the signature operations a node counts, so it relays at the lowest accepted rate.

## [1.0.13] - 2026-12-28

### Changed

- A mainnet encoder refuses new orders and swaps between two chains.

### Fixed

- Wait briefly for the UTXO tracker's mempool view to reconverge before refusing a request.
- Keep the default compression input cap when `maxInputBytes` is unusable.

## [1.0.6] - 2026-12-19

### Fixed

- Admit prelaunch Taproot reveals by binding them to the commit funder.

## [1.0.4] - 2026-12-15

### Changed

- The vendored coin files carry the BTC 980,200 and DOGE 6,498,500 mainnet genesis and its hashes.

## [1.0.3] - 2026-12-14

### Changed

- The boundary and chaos suites run in CI against current encoder behaviour.

## [1.0.2] - 2026-12-10

### Fixed

- The encoder mirrors the canonical disabled DOGE mainnet envelope recognition gates.

## [1.0.1] - 2026-12-06

### Fixed

- The mainnet prelaunch seed-source check admits the operator's exchange addresses.

## [1.0.0] - 2026-12-05

### Added
- The prelaunch address list and the mainnet validator set are filled in.
- Prelaunch builds whose first input is a seeded mainnet source are admitted.
- DOGE mainnet recognition is armed at genesis.

### Changed
- Long tests and config functions are split under the line limit.
- The vendored log shipper identity is repinned.

### Fixed
- A build step rejected after the deadline is handled.
- Node tier checks recover after a mismatch.
- Tracker readiness drops as soon as the tracker answers 429.
- String UTXO values compare numerically.
- Library fee rate and dust are validated.
- Transaction status polling is sustained and stays inside the tracker request budget.
- The compression ratio guard stays on for an unusable maximum ratio.

### Security
- Outpoint reservations are scoped per caller so one client cannot fill the global table.
- Encoder resources are bounded and unsafe build inputs are refused.
- Unknown genesis hash networks are rejected.
- Log scrubbing now covers headers objects and more secret shapes.

## [0.28.0] - 2026-11-22

### Added
- Added signed-commit Taproot reveal flows for legacy and wrapped SegWit funding inputs.
- Added multipart FILE encoding support with exact funding selection.

### Fixed
- Shared tracker readiness reads, restarted paginated UTXO reads after tip changes and bounded upstream failure logs.
- Corrected fee cap equality, exact funding selection and Dogecoin soft-dust targets.
- Prevented single-part Dogecoin reveals from paying padded output value to miners.
- Reclaimed orphaned instance locks and returned clean errors when a previous transaction is unavailable.
- Sped up large builds by adding selected inputs in linear time and parsing shared parent transactions once.

### Security
- Updated bitcoinjs-lib, tiny-secp256k1, bip32, ecpair, bs58check and vulnerable dependencies including zod, qs and minimatch.

## [0.27.0] - 2026-11-01

### Changed
- Moved the encoder to bitcoinjs-lib 7 and converged its buffer patch on the SDK copy, with the newer Node 22 base image.

### Fixed
- A coin node timeout now answers NODE_UNREACHABLE, and fee estimation fails fast when the regtest node does not answer.
- The base fee floor holds under the soft-dust surcharge, and the P2WSH reveal sweeps its surplus when caller outputs clear the floor.
- Corrected canonical input identity and legacy P2SH fee sizing.
- Startup is safer: a stale single-instance lock is now broken cleanly, and malformed JSON bodies get clean errors.
- Transaction building was corrected for script-hash legs, data outputs and input candidate selection.
- Fee estimation and node RPC helpers fail faster and report clearer errors, and serve readiness is checked more strictly.

## [0.26.2] - 2026-10-21

### Changed
- Released with the testnet arming patch; this component carries no code change.
- Updated the Node base image to 22.23.4, which fixes ten Node security issues.

## [0.26.1] - 2026-10-21

### Changed
- Pinned the bufferutils patch twin guard to the last converged SDK body while the encoder stays on bitcoinjs-lib 6.

## [0.26.0] - 2026-10-20

### Changed
- Bounded public UTXO result sets.
- Held batch notifications in the request gate and refused unknown cancel parameters.
- Mapped validation errors and checked block-0 hashes in node tier checks.

## [0.25.0] - 2026-10-18

### Changed
- Added validator wire action conformance tests, with no runtime change.

## [0.24.0] - 2026-10-17

### Added
- Added a transaction status lookup method and exposed a node tier mismatch in status readiness.

### Changed
- Priced transactions at their full size, selected inputs against the final fee and refused sub-dust payments.
- Funded multi-chunk P2WSH reveals with first-leg headroom and a surplus sweep.
- Refused non-validator transaction creation on mainnet before launch.

### Fixed
- Sized bare-multisig dust from each coin's relay rate and refused a reveal that does not spend its funded scripts.
- Kept fee tiers ordered by confirmation speed and used the relay fallback for implausible test-chain fees.

### Security
- Bumped axios, fast-uri, ip-address, proxy-addr and brace-expansion to resolve security advisories.

## [0.23.3] - 2026-10-21

### Security
- Updated the Node base image to 22.23.4 for the CVE-2026-111497 Brotli decoder fix.

## [0.23.0] - 2026-10-11

### Added
- Added the remote tracker profile that fails closed.
- Answered node rejections from broadcast_tx as error -32010 with the node code.

### Changed
- Bounded fragmented input selection at the transaction cap and refused capped unconfirmed selections.
- Rounded fees up and shared one caller fee-rate cap with a node-anchored burn backstop.

### Fixed
- Returned retryable errors for capped dust selection and deferred capped selections that contain mempool inputs.
- Mirrored exact PSBT fee totals past 2^53 from the SDK copy.

## [0.21.0] - 2026-09-29

### Added
- Exposed transaction block lookups through the tracker-backed RPC interface.

### Fixed
- Rejected constructed transaction fees below the node relay floor.

## [0.20.1] - 2026-09-23

### Fixed
- Rejected oversized request bodies before parsing, preserved node error responses, and ran the API under an init process that reaps child processes.


## [0.20.0] - 2026-09-17

### Fixed
- Reachability metadata no longer declares dynamic edges that this repository does not have.

## [0.19.0] - 2026-09-16

### Added
- Consensus: the XBRIDGE action name and its escrow role addresses are recognized.

### Changed
- Audited transitive packages move to their patched releases (lockfile only).
- Restructured under the platform code-structure standard (feature directories, snake_case files, split test suites, restored comments); consensus identity byte-identical and pinned.

## [0.18.0] - 2026-09-11

### Fixed
- A raw `estimatesmartfee` result is clamped to a per-chain sanity ceiling, `FEE_ESTIMATE_SANITY_CEILING`.
- A two-phase reveal is prefunded at a package-aware fee rate.
- UTXO dedup is linearised and tracker freshness is unified into one classifier.
- The bufferutils patch converges with the SDK copy and is pinned by a twin guard.
- The Docker image no longer tries to bake a `.env` file, so the build succeeds on the legacy builder and configuration reaches the container as environment only.

## [0.17.0] - 2026-09-10

### Added
- `release_inputs` releases held UTXOs, and a shortfall error names the reserved candidates, so held inputs are no longer read as insufficient funds.

### Fixed
- The written compression bytes are reported as `compression.data` and `compression.rawData`, so a consumer can confirm what the PSBT carries.
- Both CI call sites pass the siblings ref, so a release PR checks its siblings at the train branch rather than at develop.

## [0.16.0] - 2026-09-08

### Added
- The rate limiter logs one counter line per window when it refuses requests, naming the count and the knob to raise, so an operator can see a 429 happening.

## [0.15.4] - 2026-09-08

### Fixed
- Every output the encoder authors on Dogecoin is floored at the 0.01 DOGE soft-dust limit, so P2SH funding legs relay at any fee rate.
- `DUST_AMOUNT` is honoured as an operator floor on authored outputs.

## [0.15.0] - 2026-09-07

### Added
- An `exactInputs` createtransaction option spends the caller's UTXO list verbatim.
- The operator maintenance window is surfaced through `/status` without silencing the 503.

### Fixed
- Every named input is reserved at build time so chained sends cannot respend a UTXO.

### Changed
- The vendored coin registry is resynced from the hub.

## [0.12.0] - 2026-08-30

### Added
- The encoder gate passes ROLLCALL.

### Fixed
- Fees are sized for the whole mempool package rather than a single transaction.
- A suggested fee is never clamped below what the node will relay.
- A non-mainnet node with no fee estimate falls back to the relay floor.
- Replace-by-fee is armed without disabling spends of unconfirmed change.
- A two-phase commit funds the reveal it has to pay for.
- The OpenRPC document build covers every method, and the confirmations floor comes from the canonical registry.

### Changed
- A deployment can set the fee it takes to be mined on a quiet chain.
- Service logging routes through the shared log shim, one line per console call.

## [0.11.0] - 2026-08-25

### Changed
- Updated the BTC mainnet validator reward pool address.
- Resynced the testnet genesis registry (BTC, LTC, and DOGE first-block heights and pins) so the public testnet starts effectively empty.

### Fixed
- The fee rate chosen for a caller who supplies none is capped on test chains, where the node has no fee market to estimate from and returns a fallback that prices an ordinary action above the balance funding it.
- `feeQuote` validation now rejects an array, which previously passed the object-shape check and failed later with a misleading address error instead of a shape error.
- Cumulative log-shipper totals (`log_lines_shipped_total`, `log_lines_dropped_total`, `log_ship_failures_total`) are now published as counters instead of gauges, so rate() queries over them behave correctly.

## [0.10.0] - 2026-08-18

### Fixed
- A multi-page UTXO fetch refuses to merge pages that came from different tracker snapshots, so a rollback between pages can no longer leave orphaned outputs behind a healthy-looking freshness check.
- The key-bearing input txid is lowercased at ingest, so a mixed-case caller no longer surfaces a bogus input-selection race.
- A `rawData` payload with no data is reported back to the fee-payer as a warning, because it confirms and pays a fee without ever indexing as an action.
- The compiled size ceiling is measured after compression.
- The runtime image is pinned rather than floating.
- Code-review round fixes across the encode path (5 files).

### Security
- Raised the brace-expansion and js-yaml dependency floors and the advisory guards that pin them.

## [0.9.0] - 2026-08-14

First release of the XChain Platform release train. Every component in the train
now shares one platform version, so "XChain 0.9.0" names an exact, reproducible
set of software rather than a rough era.

### Changed
- Adopted the platform version stream. This component moves from `1.6.12` to
  `0.9.0`. **The number is lower but the release is newer**: the platform stream
  starts at 0.9.0 for the testnet series, and 1.0.0 is reserved for mainnet.

<!-- ------------------------------------------------------------------------
     Versions BELOW this line are this component's own legacy stream, from
     before the release train. They are kept for history and are NOT comparable
     to the platform versions above: a higher legacy number is an older release.
     ------------------------------------------------------------------------ -->

## [1.6.12] - 2026-08-13

### Fixed
- `npm run ci` now runs the roundtrip conformance suite, so an encoder that stops producing the golden fixture bytes fails CI.
- `CORS_ORIGIN` accepts a comma-separated allowlist matched per-origin instead of echoing a multi-value header no browser accepts.
- The explicit `OP_RETURN` 76-byte ceiling is enforced pre-compile as a `-32602` invalid-params error.
- Satoshi and fee money fields are parsed as exact integers, so `"1e8"`, `"100.5"` and `"5abc"` are rejected instead of truncated.
- An omitted `data` param defaults to `''`, so a data-omitted request builds a payment-only tx instead of crashing.
- `utxos[].scriptPubKey` is validated as bounded even-length hex instead of silently truncating through `Buffer.from(x, 'hex')`.
- The obfuscation key binds to `ins[0]` by construction and fails closed when selection races a reservation.
- P2WSH witness-stack items are sized with compactSize varint framing instead of the script-push formula.

## [1.6.11] - 2026-07-16

### Fixed
- `rbf` and `unconfirmed` are validated as strict booleans, so the string `"false"` can no longer flip UTXO-selection policy.
- `health()` and `GET /status` apply `create_tx`'s tracker-lag gate, so serve-readiness matches what `create_tx` accepts.

## [1.6.10] - 2026-06-20

### Added
- `broadcast_tx` and `p2shHex` validate raw transaction hex shape and length up front with a precise `-32602` error.

### Fixed
- Single-chunk P2WSH reveals are padded over each chain's stripped-size relay floor, fixing Litecoin `tx-size-small` rejections.
- Explicit `encoding: 'OP_RETURN'` with a payload over 76 bytes throws instead of emitting an unbroadcastable multi-OP_RETURN PSBT.
- `validateCombinedDataLength` models per-push `OP_PUSHDATA2` overhead, so dual-push payloads are measured against the real compiled size.
- The Litecoin dust threshold is corrected from 546 to 5460 litoshis.
- Tracker-fetched UTXOs are validated on arrival, and the tracker response validator enforces 64-char hex txids.
- `MAX_DATA_BYTES` is lowered to 8189 so payloads that compile past the 8192-byte ceiling are rejected up front.
- MULTISIGN change math counts the data output's value, so total outputs no longer exceed total inputs.
- MULTISIGN data outputs are sized from the actual script length rather than a flat P2PKH dust floor.
- P2WSH chunk size is capped at 476 bytes, data output values count toward the output total, and each output funds its share of the reveal fee.
- The tracker response validator requires `scriptPubKey`, catching a missing field at the boundary instead of deep in PSBT construction.

### Changed
- The tracker sync pre-flight consumes the tracker's own `synced` boolean instead of re-deriving a local threshold.
- `bitcoinjs-lib`, `ecpair`, `bip32` and `tiny-secp256k1` are pinned to exact versions.
- `BlockchainConnector` and `UtxoTracker` use `axios` instead of `cross-fetch`.
- `package-lock.json` is committed and Docker images build with `npm ci`.
- `express-rate-limit` is upgraded to v8 and its v8 option names are adopted.
- The rate-limit env var is renamed from `RATE_LIMIT_RPM` to `ENCODER_RATE_LIMIT_RPM`; operators must migrate the old name.

### Tests
- Added regression coverage for MULTISIGN output totals and for a short final MULTISIGN chunk.

## [1.6.9] - 2026-05-29

### Added
- `getUtxosFromAddress()` checks tracker sync status first and errors clearly when the tracker lags the chain tip.

## [1.6.8] - 2026-05-29

### Fixed
- Coin-node RPC calls and UTXO-tracker queries abort after a 15-second timeout instead of hanging indefinitely.

## [1.6.7] - 2026-05-29

### Fixed
- `getFirstBlock()` returns the correct ingest floor for every Litecoin, Dogecoin and Bitcoin network.

## [1.6.6] - 2026-05-29

### Changed
- `getFirstBlock()` for `bitcoin-mainnet` returns 900000, matching the decoder's mainnet ingest floor.

## [1.6.5] - 2026-05-28

### Fixed
- Max payload limits are aligned with the decoder's ingest ceiling so payloads the decoder would drop can no longer be broadcast.

## [1.6.4] - 2026-05-28

### Fixed
- Multi-chunk MULTISIGN zero-pads every chunk to a full 64-byte slot, fixing `isPoint` rejections on payloads not a multiple of 60.

## [1.6.3] - 2026-05-28

### Security
- Pinned `qs` to `^6.15.2`, remediating GHSA-q8mj-m7cp-5q26.

## [1.6.2] - 2026-04-07

### Added
- `sendRawTransaction(txHex)` on `BlockchainConnector` broadcasts signed transactions to the coin node.
- `broadcast_tx` JSON-RPC method exposes transaction broadcasting.
- `get_utxos` JSON-RPC method proxies UTXO queries to the UTXO tracker.

## [1.6.1] - 2026-04-06

### Changed
- Moved the coverage badge to its own line in README.md.

## [1.6.0] - 2026-04-06

### Added
- `feeQuote` on `create_tx` adds a protocol fee output to the PSBT when given `{ address, amount }`.
- `validateFeeQuote()` validates the fee-quote address and amount.

## [1.5.1] - 2026-04-05

### Changed
- Moved the Stryker mutation configs into `test/mutation/` and updated the npm scripts.

## [1.5.0] - 2026-04-03

### Added
- Regression test suite covering all critical encoder paths, with an `npm run test:regression` script.

## [1.4.0] - 2026-04-03

### Added
- Mutation testing with StrykerJS, with full and incremental configs and `mutate` / `mutate:quick` scripts.

## [1.3.0] - 2026-04-03

### Added
- Chaos test suite covering dependency failures, input corruption, library monkey-patching, arithmetic edges and resource exhaustion.

## [1.2.0] - 2026-04-03

### Added
- Performance suite with a benchmark harness, a soak runner, k6 load scripts and metrics helpers.

## [1.1.0] - 2026-04-03

### Added
- `src/validator.js` centralizes input validation for every `createTransaction` parameter.
- Optional API-key authentication via the `API_KEY` env var and an `x-api-key` header.
- Per-IP rate limiting, configurable CORS, a request body size limit and a combined payload size limit.
- P2WSH encoding is blocked on Dogecoin, which has no segwit support.
- Bounds and NaN guards on P2WSH output indexing and change arithmetic.

### Fixed
- `customOutputs` and UTXO values are parsed with NaN and negative guards, preventing silent fee burn.
- The explicit `fee` parameter is validated as a non-negative integer.
- `prepareData()` throws for an unknown encoding instead of returning null.
- `getBitcoinJsNetwork()` throws for an unknown network name instead of crashing at startup.
- Unexpected errors return a generic message so internals cannot leak through the API.
- The change-address error message no longer reveals the exact wallet balance.

### Changed
- All API parameters are validated via `validator.validateAll()` before reaching the encoder.

## [1.0.0] - 2026-04-02

### Changed
- Bumped version to 1.0.0.

## [0.1.5] - 2026-04-02

### Added
- Boundary test suite verifying encoder behavior at exact parameter limits, with an `npm run test:boundary` script.

### Fixed
- `MULTISIGN_SIZE` lowered from 71 to 69, which had produced oversized fake pubkeys that `p2ms()` rejected.
- `PW2SH_SIZE` lowered from 10000 to 3615 so P2WSH payloads no longer exceed the redeem-script limit.
- `estimateInputSize()` returns a conservative 350 instead of null when UTXO data is missing, preventing fee underestimation.

## [0.1.4] - 2026-04-02

### Added
- End-to-end suite validating the full pipeline from ACTION input to PSBT output across every encoding and chain.
- API-layer tests that auto-skip when no server is running.

## [0.1.3] - 2026-04-02

### Added
- Smoke test suite for fast health-check validation of every core building block, via `npm run smoke-test`.

## [0.1.2] - 2026-04-02

### Added
- Integration suite covering payload fidelity, encoding types, obfuscation, fees, custom outputs and multi-chain behavior.
- Shared test helpers for deobfuscation and for UTXO and ACTION fixtures.

## [0.1.1] - 2026-04-02

### Added
- Unit test suite covering every encoder module, with an `npm run test:unit` script.

## [0.1.0] - 2026-04-02

### Added
- `customOutputs` support in `createTransaction` adds arbitrary payment outputs alongside OP_RETURN data.
