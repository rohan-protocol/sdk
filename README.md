
# 🛡️ Rohan Protocol (`v0.9.0`)

### Client-side ZKIR v3 policy proofs and confidential settlement for AI agents on Midnight

**Prove a numeric policy locally (`publicMin <= secret <= publicMax`), keep the raw value out of model-visible tool arguments with `secretEnvVar`, and submit a proof-bound transaction through the configured relayer.**

[![NPM @rohan-protocol/mcp](https://img.shields.io/npm/v/@rohan-protocol/mcp?style=flat-square&color=black&label=%40rohan-protocol%2Fmcp)](https://www.npmjs.com/package/@rohan-protocol/mcp)
[![Glama MCP Server](https://glama.ai/mcp/servers/rohan-protocol/sdk/badges/score.svg)](https://glama.ai/mcp/servers/rohan-protocol/sdk)
[![MCP Rush](https://mcprush.com/badge/rohan-protocol-mcp/score.svg)](https://mcprush.com/to/rohan-protocol-mcp?ref=badge)
[![Midnight Network](https://img.shields.io/badge/Midnight-Preprod-8A2BE2?style=flat-square)](https://midnight.network/)

[Benchmark](#local-policy-proof-benchmark) · [Why Rohan](#why-rohan) · [MCP tools](#mcp-tools) · [Client setup](#mcp-client-setup) · [Architecture](#architecture) · [Security](#security-and-technical-boundaries)
> **The Sovereign Privacy & Settlement Layer for Autonomous AI Agents on the Midnight Blockchain.**

Rohan Protocol provides client-side ZKIR v3 range proofs, confidential intent commitments, Ed25519 `did:key` signing, and an offline/on-chain audit lifecycle. Confidential JSON payloads are canonicalized using RFC 8785 JCS and hashed locally; policy proof secrets are processed in a local Node.js worker.

## Closed-loop multi-agent architecture

The MCP server exposes complementary settlement and audit workflows:

1. **Numeric policy proof (`rohan_prove_policy_handshake`):** proves locally that `publicMin <= secretAmount <= publicMax` using the bundled ZKIR v3 PLONK circuit (`k=9`). The proof is bound to a finalized transaction before submission. `secretEnvVar` (`ROHAN_SECRET_*`) keeps the value out of the model's tool arguments; `dryRun: true` runs local proving without submitting a transaction.
2. **Confidential digest handshake (`rohan_execute_handshake`):** canonicalizes a JSON payload using RFC 8785 JCS, computes its SHA-256 digest locally, and submits a signed handshake commitment through the relayer. It also supports `dryRun: true`.

The relayer handles submission and sponsorship for live settlements. On-chain confirmation requires network access; local dry runs do not submit transaction bytes.

## MCP tools

| Tool | Purpose |
| --- | --- |
| `rohan_execute_handshake` | Submit or locally preview a confidential digest handshake. The legacy `rohan_zk_handshake` name is also accepted. |
| `rohan_prove_policy_handshake` | Create and settle a local ZKIR v3 policy range proof; supports an opt-in dry run. |
| `rohan_get_ledger_state` | Read the current anchored state, block height, and last transaction hash. |
| `rohan_get_transaction_history` | Read recent settlement transactions and receipts. |
| `rohan_verify_commitment` | Verify a plaintext digest or `RohanAuditBundle` locally. |
| `rohan_get_agent_status` | Report local identity metadata and relayer reachability. |

## Monorepo packages

* [`@rohan-protocol/sdk`](packages/sdk): Node.js SDK with handshake submission, V2 policy relayer helpers, Ed25519 `did:key` signing, and audit-bundle verification. The `/identity` entry point exposes browser-compatible verification primitives.
* [`@rohan-protocol/mcp`](packages/mcp): MCP stdio server and `rohan-shield` CLI, including the bundled client-side ZKIR v3 prover.
* [`@rohan-protocol/webmcp`](packages/webmcp): Browser-native WebMCP shield with zero-width character sanitization.

## Documentation and examples

* [Quickstart](docs/quickstart.md)
* [SDK & A2A Non-Repudiation Guide](docs/sdk-a2a-guide.md)
* [Architecture & Security Model](docs/architecture-security.md)
* [API & MCP Tool Reference](docs/api-reference.md)
* [Examples](examples/)

## Quickstart

### Run a local ZK proof benchmark

Requires Node.js 20 or later. This dry run performs local proving and binding; it does not submit a transaction.

```bash
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield prove --dry-run --warm
```

### Install and use the SDK

```bash
npm install @rohan-protocol/sdk@0.9.0
```

```typescript
import {
  RohanClient,
  InMemoryEd25519Signer,
  verifyAuditBundle,
} from '@rohan-protocol/sdk';

const signer = await InMemoryEd25519Signer.generate();
const client = new RohanClient({ network: 'preprod', signer });

const deal = { budgetUsd: 75000, approvalCode: 'AUTH-99' };
const receipt = await client.submitHandshake({
  intent: 'Vendor Purchase Order #1042',
  confidentialPayload: deal,
});

const audit = await verifyAuditBundle(receipt.auditBundle!, deal);
console.log('Valid audit bundle?', audit.valid);
signer.destroy();
```

## Security notes

* **Canonicalization and input bounds:** RFC 8785 JCS; the SDK limits plaintext verification payloads to 256 KB. MCP input validation also applies per-tool bounds.
* **Policy proof assets:** The MCP build copies policy-v2 circuit, key, and ZKIR files into its `dist` tree. The prover checks the bundled assets against `manifest.sha256.json`. The `bls_midnight_2p9` SRS is fetched from `srs.midnight.network` on cache miss and checked against its pinned size and SHA-256 before use.
* **Secret handling:** Prefer `secretEnvVar` for confidential policy values. A `did:key` demonstrates control of a key, not KYC identity. JavaScript and V8 cannot guarantee erasure of every transient in-memory copy.
* **Audit:** `verifyAuditBundle()` validates the supported V1 and policy-proof bundle formats offline. Offline verification does not establish that a transaction was included on-chain.

## License

Apache-2.0. Copyright (c) 2026 Rohan Protocol Authors.
