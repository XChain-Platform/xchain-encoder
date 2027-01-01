#!/usr/bin/env node
/*
 * Copyright © 2025–2026 Dankest, LLC
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Licensed under the GNU Affero GPL v3.0 or later; see LICENSE.md.
 * A commercial license is available - contact legal@dankest.llc.
 *
 * Generates docs/openrpc.json (OpenRPC 1.3.2) for the encoder's JSON-RPC API.
 * METHODS below mirrors the jsonRpcController in src/api.js; the unit test
 * test/unit/api/openrpc_coverage.test.js fails if the two drift apart.
 *
 * Run: node docs/openrpc.build.js
 */
const fs = require('fs');
const path = require('path');
const { ENVELOPE_MAX_PAYLOAD } = require('../src/common/validator/constants.js');
const formatInteger = (value) => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

const str = (description, extra) => Object.assign({ type: 'string', description }, extra);
const int = (description) => ({ type: 'integer', description });
const bool = (description) => ({ type: 'boolean', description });

const METHODS = [
    {
        name: 'ping',
        summary: 'Health check; reports the running encoder version.',
        params: [],
        result: { name: 'pong', schema: { type: 'object', properties: { status: str('"success"'), version: str('encoder semver') } } },
    },
    {
        name: 'health',
        summary: 'Probe hard dependencies (UTXO tracker, coin-node network tier) and report reachability and sync state.',
        description: 'Unlike ping, a health failure means the encoder cannot serve requests correctly. '
            + 'When the tracker is unreachable the fields stay at their defaults (false / null). '
            + 'The coin node\'s network tier is checked on every probe under a short deadline; an unchecked tier '
            + 'reads node_tier_checked false and does not by itself make the encoder unready.',
        params: [],
        result: { name: 'health', schema: { type: 'object', properties: { tracker_reachable: bool('UTXO tracker reachable'), tracker_synced: bool('tracker is serveable: synced, inside our lag bounds on both sides, not halted, and mempool-reconverged'), tracker_lag: { type: ['integer', 'null'], description: 'tracker block lag, or null when unknown/unreachable; negative means the tracker is ahead of the node' }, tracker_halted: bool('tracker stopped polling on an unrecoverable reorg'), tracker_mempool_ready: bool('tracker has reconverged its mempool, so an already-spent confirmed output can be filtered out'), tracker_rate_limited: bool('the failed tracker probe received HTTP 429; context only, it never changes readiness'), tracker_unready_cause: str('closed reason for tracker unavailability; never forwards tracker-authored text', { enum: ['none', 'unreachable', 'rate_limited', 'halted', 'behind_lag', 'ahead_of_node', 'not_synced', 'mempool_not_ready', 'sync_signal_missing'] }), node_tier_mismatch: { type: ['string', 'null'], description: 'why the coin node is on the wrong network tier, or null; a non-null value means every money method refuses the node' }, node_tier_checked: bool('the coin node\'s network tier has been confirmed (matching or mismatched); false means it could not be read yet'), maintenance: { type: ['object', 'null'], description: 'operator-declared scheduled-maintenance window, or null; context only, it never changes the readiness fields above', properties: { active: { type: 'boolean' }, reason: { type: 'string' }, since: { type: ['string', 'null'] }, until: { type: 'string' } } } } } },
    },
    {
        name: 'estimate_fee',
        summary: 'Suggested fee tiers in base-units per vByte (sat/koinu/litoshi) from the node\'s estimatesmartfee.',
        description: 'On Dogecoin mainnet low and medium stay within 1 and 2 times the node\'s 12-block estimate while its mempool fits in one block, and high is the node\'s own next-block answer. '
            + 'A mainnet node with no estimate yet gives a default rate per tier. No tier is under what the node relays now, counting the minimum of a full mempool.',
        params: [],
        result: { name: 'tiers', schema: { type: 'object', properties: { low: int('6-block target'), medium: int('3-block target'), high: int('next-block target') } } },
    },
    {
        name: 'create_tx',
        summary: 'Build an unsigned PSBT embedding an XChain ACTION payload. The caller signs and broadcasts.',
        description: 'Encoding auto-selects OP_RETURN for payloads ≤76 bytes, else P2SH (two-transaction flow: '
            + 'call once for the funding tx, then again with p2shHash/p2shHex to build the reveal tx). '
            + 'rawData is decoded as Latin-1 so arbitrary bytes round-trip losslessly. '
            + 'Dogecoin has no segwit: P2WSH and TAPROOT encodings are rejected on DOGE networks. '
            + 'encoding:"TAPROOT" (BTC/LTC; explicit, or selected by AUTO for a tapscript-capable signer) normally uses a single-call two-transaction flow: the result '
            + 'carries the commit PSBT (psbt), the pre-built reveal PSBT (revealPsbt) and an `envelope` recovery '
            + 'record ({commitTxid, commitVout, commitValue, commitAddress, internalPubkey, tapleafHash, '
            + 'controlBlock, dust, revealFee}) that the wallet must persist durably BEFORE broadcasting the commit; '
            + 'sign both, broadcast commit then reveal. A P2PKH or P2SH-P2WPKH source uses the two-step variant: '
            + 'options.twoStepEnvelope returns only the commit PSBT and envelope leaf, then replaying create_tx with '
            + 'options.envelopeCommitHex set to the fully signed commit returns the reveal PSBT in psbt, built against '
            + 'the signed commit txid. On a mainnet the commit of either form also holds money, as far as its change allows, for a reveal at up to 3 base units per vB, '
            + 'and the reveal pays its own rate and returns the rest as change. The reveal of a single-call pair has a fixed fee: if the node minimum passes it, '
            + 'replay create_tx with options.envelopeCommitHex for a new reveal, or cancel. TAPROOT requires compressedPubKey (the envelope internal key), native-segwit '
            + `inputs on the one-call path, and accepts payloads up to the ${formatInteger(ENVELOPE_MAX_PAYLOAD)}-byte envelope ceiling. `
            + 'Caller customOutputs cannot use TAPROOT because commit-side payments are not credited to the reveal action; '
            + 'AUTO uses P2WSH instead, while the protocol feeQuote output remains valid on the TAPROOT commit. '
            + 'An unknown top-level param is refused with -32602 rather than ignored, as unknown options keys are.',
        params: [
            { name: 'pubkey', required: true, schema: str('caller identity: sender address (base58 or bech32) or public key hex, compressed (02/03 + 64 hex) or uncompressed (04 + 128 hex). An uncompressed key resolves to its P2PKH address and cannot use P2WSH or TAPROOT. Send the same value on the funding and reveal calls: an address does not say how long its key is. A P2SH reveal by base58 address is refused with -32602 when neither the funding inputs nor compressedPubKey show its key and the fee would not relay for an uncompressed one; send the key hex instead') },
            { name: 'data', schema: str('ACTION payload string (pipe-delimited, from xchain-sdk createAction)') },
            { name: 'rawData', schema: str('additional raw bytes, Latin-1 decoded (gated-FILE ciphertext, ECIES envelopes)') },
            { name: 'utxos', schema: { type: 'array', description: 'explicit UTXOs; fetched from the UTXO tracker when omitted (max 500)', items: { type: 'object' } } },
            { name: 'customOutputs', schema: { type: 'array', description: 'extra outputs [{address, value}] (max 100); value is base units, pass amounts above 2^53-1 as an exact decimal string', items: { type: 'object' } } },
            { name: 'feeQuote', schema: { type: 'object', description: 'protocol fee output {address, amount} from the hub/indexer fee quote' } },
            { name: 'fee', schema: int('absolute fee in base units (rejected if over the fee-rate cap). It may be raised to carry unconfirmed ancestors or to the least the node relays the transaction for; any raise is reported in warnings and the final charged amount is returned as fee.') },
            { name: 'feePerKb', schema: int('fee rate in base units per kB (clamped to the fee-rate cap); omitted, the rate is the next-block estimate and no less than the high tier of estimate_fee') },
            { name: 'dust', schema: int('dust threshold override') },
            { name: 'rbf', schema: bool('signal replace-by-fee') },
            { name: 'unconfirmed', schema: bool('allow spending unconfirmed UTXOs') },
            { name: 'encoding', schema: str('force a carrier, or "AUTO" to let the encoder pick the smallest-footprint one this network and signer support (OP_RETURN for payloads that fit one output, else TAPROOT where available, else P2WSH, else P2SH; an uncompressed pubkey always gets P2SH there). AUTO is an OPT-IN because it can resolve to TAPROOT, which returns a commit/reveal PAIR instead of one PSBT. Omitting encoding keeps the legacy behaviour (OP_RETURN, else P2SH) unchanged.', { enum: ['OP_RETURN', 'MULTISIGN', 'P2SH', 'P2WSH', 'TAPROOT', 'AUTO'] }) },
            { name: 'change', schema: str('change address (defaults to sender)') },
            { name: 'p2shHash', schema: str('funding txid: switches to the P2SH/P2WSH reveal (tx2) flow') },
            { name: 'p2shHex', schema: str('funding tx raw hex (required with p2shHash)') },
            { name: 'compressedPubKey', schema: str('compressed public key when pubkey is an address') },
            { name: 'compress', schema: bool('transparent FILE payload compression (deflate-raw, kept only when it is smaller and within the 150:1 guard), which appends the COMPRESSION field to a FILE v0 ACTION string. ON BY DEFAULT: omit this to take the deployment default, pass false to opt out. An EXPLICIT true that cannot be honoured is an error (a non-FILE action has nowhere to record the marker; a token-gated FILE\'s COMPRESSION means inflate-after-decrypt and belongs to the client that compressed before encrypting; an action that already declares a codec is never re-compressed). The default pass simply rides raw in those cases and says why in the result.') },
            { name: 'attachPrevTx', schema: bool('attach each segwit input\'s FULL previous transaction alongside its witnessUtxo; default off. Only a hardware signer needs it: a Ledger derives the outpoint it signs from the prev tx it is handed, so a witnessUtxo-only input cannot be signed on the device. Off by default because it costs one node round trip per input plus the prev tx bytes in every copy of the PSBT.') },
            { name: 'options', schema: { type: 'object', description: 'per-call capabilities. signerSupportsTapscript (boolean, default false) tells AUTO whether this caller can sign a tapscript script-path spend; without it AUTO never selects TAPROOT, because the reveal must be signable before the commit is broadcast. exactInputs (boolean, default false) turns UTXO selection off: the supplied utxos array becomes the exact input set, in the given order, all of it, with no value sort and no stop at sufficiency. Requires a non-empty caller-supplied utxos array, is refused with p2shHash, and errors rather than silently dropping a named outpoint (a duplicate, or an unconfirmed one under unconfirmed=false). Use it to build a CPFP child that must descend from every unconfirmed output of a stuck chain, or to chain a transaction onto a specific change output. twoStepEnvelope (boolean, TAPROOT only) allows a non-native-segwit commit and returns no reveal yet. envelopeCommitHex (TAPROOT only) takes that fully signed raw commit and returns its reveal PSBT in psbt, using the signed txid. The caller must replay the commit response envelope.dust as the reveal dust parameter. Dust is not verified from the signed commit: omitting it or supplying a smaller value pays the difference as reveal miner fee up to the burn ceiling, while a larger value reduces that fee and is refused only if the commit becomes underfunded. envelopeDust is valid only alongside envelopeCommitHex and optionally carries the commit response envelope.dust as a comparison baseline; a mismatch adds ENVELOPE_DUST_MISMATCH to warnings without refusing the reveal. Unknown keys are refused.' } },
        ],
        result: { name: 'tx', schema: { type: 'object', properties: { psbt: str('unsigned PSBT, hex (the commit PSBT for TAPROOT, or the reveal PSBT when options.envelopeCommitHex is supplied)'), encoding: str('encoding actually used (the resolved carrier when AUTO was requested)'), fee: int('miner fee charged by the transaction in psbt, measured from its known inputs minus outputs'), requestedFee: int('explicit fee parameter supplied by the caller; omitted when fee was not supplied'), compression: { type: 'object', description: 'present whenever compression ran: {compressed, rawLength, storedLength, reason}. reason names why a payload rode raw (not-a-file-action, gated-file, codec-already-declared, not-smaller, ratio-guard, over-input-cap, deflate-failed).' }, revealPsbt: str('TAPROOT one-call path only: pre-built reveal PSBT, hex'), envelope: { type: 'object', description: 'TAPROOT only: envelope leaf and recovery record including dust, the applied dust value to replay on a two-step reveal; commitTxid is omitted from the first two-step response and populated from the signed commit on the reveal response' }, carrierScripts: { type: 'array', description: 'P2SH/P2WSH/TAPROOT: carrier scripts (hex) for verify-before-sign', items: { type: 'string' } }, warnings: { type: 'array', description: 'present only when the built transaction carries a caveat the caller should see before signing; each entry is {code, message}. FEE_RAISED_FOR_ANCESTORS reports a CPFP uplift, FEE_RAISED_TO_RELAY_MINIMUM reports a transaction fee floor raise, and REVEAL_PREFUND_RAISED reports extra value reserved for a reveal package. ENVELOPE_DUST_MISMATCH means reveal dust differs from the caller-provided commit envelope dust and changes the reveal miner fee. RAWDATA_ONLY_NOT_DECODED means rawData sent without data is not indexed as an ACTION. REVEAL_LEG_UNDERSIZED means a P2SH or P2WSH reveal lacks a relay-floor value output or its value outputs leave less fee than requested. REVEAL_FEE_OVER_BACKSTOP means a padded P2WSH reveal exceeds the node-anchored burn ceiling; review the fee before signing.', items: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } } }, reservation: { type: 'object', description: 'receipt for the input reservations this build kept: {id, outpoints, expiresAt}. Present whenever the build claimed at least one outpoint. Pass id to release_inputs the moment you know you will not broadcast, so an abandoned compose does not hold the address\'s inputs for the rest of the reservation window.', properties: { id: str('reservation ticket id (32-char lowercase hex)'), outpoints: { type: 'array', items: { type: 'string' } }, expiresAt: int('epoch ms the last of these reservations lapses at') } } } } },
    },
    {
        name: 'create_envelope_cancel_tx',
        summary: 'Build the key-path cancel PSBT sweeping an unrevealed TAPROOT envelope commit back to the caller.',
        description: 'Rebuilds the sweep from the persisted recovery record alone; the PSBT carries '
            + 'tapInternalKey and tapMerkleRoot so the signer can compute the BIP341 tweak. The cancel conflicts '
            + 'with the reveal by construction (same outpoint): treat it as a replacement of the reveal.',
        params: [
            { name: 'commitTxid', required: true, schema: str('commit transaction id (64-char hex)') },
            { name: 'commitVout', required: true, schema: int('commit output index') },
            { name: 'commitValue', required: true, schema: int('commit output value in base units') },
            { name: 'internalPubkey', required: true, schema: str('envelope internal key: 66-char compressed or 64-char x-only hex') },
            { name: 'tapleafHash', required: true, schema: str('BIP341 tapleaf hash of the envelope script (64-char hex); the single-leaf merkle root') },
            { name: 'destination', required: true, schema: str('address to sweep the commit value to') },
            { name: 'feePerKb', schema: int('fee rate in base units per kB (clamped to the fee-rate cap); omitted, the rate is the next-block estimate and no less than the high tier of estimate_fee') },
            { name: 'replacebyfee', schema: bool('signal replace-by-fee') },
        ],
        result: { name: 'cancel', schema: { type: 'object', properties: { psbt: str('unsigned key-path sweep PSBT, hex'), encoding: str('"TAPROOT"'), cancel: bool('always true'), fee: int('miner fee funded, base units'), reservation: { type: 'object', description: 'receipt for the commit-outpoint reservation this cancel kept: {id, outpoints, expiresAt}; pass id to release_inputs if the cancel is abandoned', properties: { id: str('reservation ticket id (32-char lowercase hex)'), outpoints: { type: 'array', items: { type: 'string' } }, expiresAt: int('epoch ms the reservation lapses at') } } } } },
    },
    {
        name: 'release_inputs',
        summary: 'Hand back the input reservations one earlier build took, named by its reservation ticket id.',
        description: 'A successful create_tx / create_envelope_cancel_tx keeps its inputs reserved for five minutes, '
            + 'because the caller is expected to sign and broadcast them. A wallet that composes when its send modal '
            + 'opens abandons most of those builds, and each abandoned one holds the address\'s inputs for the rest of '
            + 'the window, so the next compose on a few-UTXO address reports insufficient funds against its own money. '
            + 'Call this as soon as you know you will not broadcast. Ownership is enforced by the ticket: the id is '
            + 'unguessable and every outpoint is freed only while it still carries the stamp that build wrote, so a '
            + 'claim another call has since taken over is reported in `retained` and left in place. Idempotent and '
            + 'never an error: an unknown, expired or already-released ticket returns found:false with empty lists.',
        params: [{ name: 'reservationId', required: true, schema: str('reservation ticket id from result.reservation.id (32-char lowercase hex)') }],
        result: { name: 'release', schema: { type: 'object', properties: { reservationId: str('the ticket id that was presented'), found: bool('the ticket was live and has now been consumed; false for an unknown, expired or already-released ticket'), released: { type: 'array', description: 'outpoints ("txid:vout") this call freed', items: { type: 'string' } }, retained: { type: 'array', description: 'outpoints on the ticket whose reservation had already lapsed and been re-taken by another build, so they were left alone', items: { type: 'string' } } } } },
    },
    {
        name: 'broadcast_tx',
        summary: 'Broadcast a signed raw transaction to the coin node.',
        params: [{ name: 'tx_hex', required: true, schema: str('signed raw transaction hex') }],
        result: { name: 'broadcast', schema: { type: 'object', properties: { txid: str('transaction id') } } },
    },
    {
        name: 'get_utxos',
        summary: 'List UTXOs for an address (proxied from xchain-utxo-tracker).',
        description: 'The response is bounded (default 10000 UTXOs, configurable with UTXO_TRACKER_MAX_ADDRESS_UTXOS). '
            + 'An address holding more is refused with error -32010 (data.reason UTXO_SET_TOO_LARGE, data.limit the cap); '
            + 'the set is never truncated and a refusal is never returned as an empty set.',
        params: [{ name: 'address', required: true, schema: str('address to query') }],
        result: { name: 'utxos', schema: { type: 'array', items: { type: 'object' } } },
    },
    {
        name: 'get_tx_status',
        summary: 'Classify a transaction as present in the node mempool, confirmed on chain, or unknown.',
        description: 'Checks the coin node mempool first, then the UTXO tracker chain index. '
            + 'Unknown is returned only after the tracker has committed the node tip; tracker lag or a lookup failure is an error.',
        params: [{ name: 'txid', required: true, schema: str('transaction id (64-character hexadecimal string)') }],
        result: {
            name: 'transaction_status',
            schema: {
                type: 'object',
                properties: {
                    status: str('transaction location', { enum: ['mempool', 'chain', 'unknown'] }),
                },
                required: ['status'],
            },
        },
    },
    {
        name: 'get_tx_block',
        summary: 'Locate the confirmed block containing a transaction (proxied from xchain-utxo-tracker).',
        description: 'Returns null when the well-formed txid is unknown, unindexed, or was rolled back. '
            + 'The sync fields identify the tracker tip that served the lookup.',
        params: [{ name: 'txid', required: true, schema: str('transaction id (64-character hexadecimal string)') }],
        result: {
            name: 'block',
            schema: {
                type: ['object', 'null'],
                properties: {
                    block_hash: str('hash of the confirmed block'),
                    block_height: int('height of the confirmed block'),
                    sync: {
                        type: 'object',
                        properties: {
                            committed_height: int('tracker committed tip height'),
                            committed_hash: str('tracker committed tip hash'),
                        },
                    },
                },
            },
        },
    },
];

const spec = {
    openrpc: '1.3.2',
    info: {
        title: 'XChain Encoder API',
        version: '1.0.0',
        description: 'Stateless JSON-RPC 2.0 service (POST /) that builds unsigned PSBTs embedding '
            + 'XChain ACTION payloads into BTC/LTC/DOGE transactions. One instance per chain. The public '
            + 'deployment is path-routed per coin: https://encoder.xchain.io/{COIN}/ (COIN = BTC/TBTC, '
            + 'LTC/TLTC, DOGE/TDOGE). Auth is optional: when the operator configures an API key, requests '
            + 'need an x-api-key header; the public instances run open. Errors follow JSON-RPC 2.0 '
            + '({code, message}): -32602 invalid params, -32603 internal, -32001 unauthorized, -32029 rate '
            + 'limited, -32010 UTXO set too large (get_utxos). See the registry at https://docs.xchain.io/protocol/Error_Codes.md. '
            + 'LLM-friendly docs: https://docs.xchain.io/llms.txt',
        license: { name: 'AGPL-3.0-or-later', url: 'https://docs.xchain.io/legal/LICENSING.md' },
    },
    servers: [{ name: 'public', url: 'https://encoder.xchain.io/{COIN}/', variables: { COIN: { default: 'BTC', enum: ['BTC', 'TBTC', 'LTC', 'TLTC', 'DOGE', 'TDOGE'] } } }],
    methods: METHODS.map((m) => ({
        name: m.name,
        summary: m.summary,
        description: m.description,
        paramStructure: 'by-name',
        params: (m.params || []).map((p) => ({ name: p.name, required: !!p.required, schema: p.schema })),
        result: m.result,
    })),
};

// Writing is the SCRIPT's job, not the module's, so a test can require this file
// for the spec it would emit and compare it against the checked-in artifact
// without rewriting that artifact mid-run (see test/unit/api/openrpc_coverage.test.js).
if (require.main === module) {
    const out = path.join(__dirname, 'openrpc.json');
    fs.writeFileSync(out, JSON.stringify(spec, null, 2) + '\n');
    console.log(`wrote ${out}: ${spec.methods.length} methods`);
}

module.exports = { spec, METHODS };
