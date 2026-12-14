<div align="center">

# 🛡️ Rohan Protocol (`v0.9.0`)

### Client-side ZKIR v3 policy proofs and confidential settlement for AI agents on Midnight

**Prove a numeric policy locally (`publicMin <= secret <= publicMax`), keep the raw value out of model-visible tool arguments with `secretEnvVar`, and submit a proof-bound transaction through the configured relayer.**

[![NPM @rohan-protocol/mcp](https://img.shields.io/npm/v/@rohan-protocol/mcp?style=flat-square&color=black&label=%40rohan-protocol%2Fmcp)](https://www.npmjs.com/package/@rohan-protocol/mcp)
[![NPM @rohan-protocol/sdk](https://img.shields.io/npm/v/@rohan-protocol/sdk?style=flat-square&color=blue&label=%40rohan-protocol%2Fsdk)](https://www.npmjs.com/package/@rohan-protocol/sdk)
[![Glama MCP Server](https://glama.ai/mcp/servers/rohan-protocol/sdk/badges/score.svg)](https://glama.ai/mcp/servers/rohan-protocol/sdk)
[![MCP Rush](https://mcprush.com/badge/rohan-protocol-mcp/score.svg)](https://mcprush.com/to/rohan-protocol-mcp?ref=badge)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache%202.0-green.svg?style=flat-square)](LICENSE)
[![Midnight Network](https://img.shields.io/badge/Midnight-Preprod-8A2BE2?style=flat-square)](https://midnight.network/)

[Benchmark](#local-policy-proof-benchmark) · [Why Rohan](#why-rohan) · [MCP tools](#mcp-tools) · [Client setup](#mcp-client-setup) · [Architecture](#architecture) · [Security](#security-and-technical-boundaries)

</div>

> **Network defaults:** The SDK and MCP target Midnight Preprod by default. The V1 handshake contract default is `585ac0c4…`; the MCP policy-v2 default is `68c4804c…`. A configured address is not a guarantee of current network or relayer availability. Live settlement depends on the configured relayer.

## Why Rohan

Agent workflows often need to prove that a private numeric value satisfies a public range without passing that value through a model-visible tool argument. Rohan provides two complementary workflows:

- **Policy proofs:** `rohan_prove_policy_handshake` uses the bundled `rohan_policy_v2` ZKIR v3 circuit (`k=9`) to prove `publicMin <= secretAmount <= publicMax` locally in a Node.js worker thread, then sends a bound transaction to the relayer for settlement.
- **Digest handshakes:** `rohan_execute_handshake` canonicalizes a JSON payload using RFC 8785 JCS, computes its SHA-256 digest locally, and submits a signed handshake commitment.

Prefer `secretEnvVar` for policy values. A direct `secretAmount` is part of the tool arguments and may be visible to the model host. An environment variable avoids putting the raw value in those arguments, but does not protect it from the local MCP process, machine, or its logging configuration.

## Local policy proof benchmark

Requires Node.js and the `@rohan-protocol/mcp` package. This command runs local proving and transaction binding without submitting a transaction:

```bash
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield prove --dry-run --warm
```

On an SRS cache miss, the prover may download the pinned `bls_midnight_2p9` parameters from Midnight's SRS host and verify their size and SHA-256 before caching. The dry run does not mean that no network request will occur on a cold cache; it means no settlement transaction is submitted.

To use a local secret environment variable in a POSIX shell, set it through your trusted secret manager or shell environment and pass its **name** to the CLI:

```bash
export ROHAN_SECRET_BUDGET='<set securely on this host>'
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield prove --dry-run --secret-env ROHAN_SECRET_BUDGET
```

## MCP tools

`@rohan-protocol/mcp` exposes six annotated tools and the read-only `rohan://identity` resource.

| Tool | Mode | Purpose |
| --- | --- | --- |
| `rohan_prove_policy_handshake` | Local proof + relayer submission | Prove a uint64 range policy locally; accepts `secretEnvVar` or `secretAmount`, supports `dryRun`, and retries stale contract state up to two times. |
| `rohan_execute_handshake` | Write or local preview | Submit a signed RFC 8785/SHA-256 handshake commitment; supports `dryRun`. The legacy `rohan_zk_handshake` name is accepted. |
| `rohan_get_ledger_state` | Read | Read the anchored state, block height, and last transaction hash. |
| `rohan_get_transaction_history` | Read | List settlement receipts; limit defaults to 10 and is capped at 50. |
| `rohan_verify_commitment` | Local audit | Verify a plaintext payload digest or a portable `RohanAuditBundle` locally. |
| `rohan_get_agent_status` | Diagnostics | Report local identity metadata, configured contracts, and relayer reachability. |

## MCP client setup

Configure Claude Desktop, Cursor, or another stdio-compatible MCP client:

```json
{
  "mcpServers": {
    "rohan-shield": {
      "command": "npx",
      "args": ["-y", "--package", "@rohan-protocol/mcp@0.9.0", "rohan-shield"]
    }
  }
}
```

Provide `ROHAN_SECRET_*` values through the MCP host's protected environment configuration when you need `secretEnvVar`; do not put the raw secret in tool arguments or prompts. On first startup, the server provisions an Ed25519 identity at `~/.rohan/agent-identity.json` (directory/file permissions `0700`/`0600` on POSIX). `ROHAN_AGENT_PRIVATE_KEY`, if configured, overrides the local keystore.

Useful CLI commands:

```bash
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield init
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield status
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield prove --dry-run
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield verify ./audit-bundle.json --online
```

`prove` currently requires `--dry-run`; live policy settlement is performed through the MCP tool. `verify --online` checks the on-chain policy-v2 commitment for a policy-proof bundle. Offline bundle verification does not establish on-chain inclusion.

## Monorepo packages

| Package | Role |
| --- | --- |
| [`@rohan-protocol/mcp`](packages/mcp) | Local stdio MCP server and `rohan-shield` CLI, including bundled policy-v2 contract, key, and ZKIR artifacts. |
| [`@rohan-protocol/sdk`](packages/sdk) | Node.js client for handshake commitments, policy-v2 relayer HTTP calls, Ed25519 `did:key` signing, and audit-bundle verification. Browser-compatible verification primitives are available from `@rohan-protocol/sdk/identity`. |
| [`@rohan-protocol/webmcp`](packages/webmcp) | Browser WebMCP shield with input sanitization, including zero-width character protection. |

The MCP package uses `@midnightntwrk/zkir-v3`, `@midnightntwrk/ledger-v9`, and `@midnight-ntwrk/compact-runtime`. Its bundled policy-v2 assets include a prover key (446,172 bytes), verifier key, contract code, and ZKIR files. The manifest pins the bundled files; the SRS parameters are separately pinned and verified when fetched.

## Architecture

```text
┌─────────────────────────────────────────────────────────────────────┐
│                    MCP HOST / AGENT                                 │
│  Tool call supplies secretEnvVar name, not the raw policy value     │
└──────────────────────────────┬──────────────────────────────────────┘
                               │ local tool execution
                               ▼
┌─────────────────────────────────────────────────────────────────────┐
│                @rohan-protocol/mcp                                  │
│  Validates inputs; runs ZKIR v3 proving in a Node.js worker thread  │
│  Binds a finalized transaction; signs the request with Ed25519      │
└──────────────────────────────┬──────────────────────────────────────┘
                               │ policy transaction + signed request
                               ▼
┌─────────────────────────────────────────────────────────────────────┐
│                CONFIGURED ROHAN RELAYER                             │
│  Handles the submission and configured sponsorship workflow         │
└──────────────────────────────┬──────────────────────────────────────┘
                               │ network settlement
                               ▼
┌─────────────────────────────────────────────────────────────────────┐
│                MIDNIGHT PREPROD                                     │
│  Policy-v2 commitment and handshake state, according to workflow   │
└─────────────────────────────────────────────────────────────────────┘
```

## Security and technical boundaries

| Control | What it does | Boundary |
| --- | --- | --- |
| `secretEnvVar` validation | Restricts names to `ROHAN_SECRET_[A-Z0-9_]{1,48}` and rate-limits repeated failed probes per variable. | A direct `secretAmount` remains visible in tool arguments; neither mode protects against a compromised MCP host or local process. |
| Artifact integrity | Verifies bundled policy-v2 artifacts against `manifest.sha256.json`; verifies downloaded SRS parameters against pinned size and SHA-256. | Integrity checks establish that files match the package's manifest, not that the circuit or deployment is independently audited. |
| Selective disclosure | Omits `disclosureSaltHex` unless `includeDisclosureSalt: true` is requested. | Sharing an opening may allow brute-force checks over narrow public ranges. |
| Identity | Ed25519 `did:key` signs supported request envelopes. | A `did:key` proves control of a key, not KYC identity. Protect and back up the local key appropriately. |
| Memory handling | Worker teardown and SDK helpers clear retained buffers where implemented. | JavaScript/V8 garbage collection cannot guarantee erasure of every transient copy in process memory. |
| Sponsorship | The relayer handles sponsored settlement for live policy transactions when configured and available. | Sponsorship, quotas, latency, and network availability are operator-dependent; dry runs do not settle on-chain. |

## Documentation and license

- [Quickstart](docs/quickstart.md)
- [SDK & A2A guide](docs/sdk-a2a-guide.md)
- [Architecture and security](docs/architecture-security.md)
- [MCP/API reference](docs/api-reference.md)
- [Examples](examples/)

Licensed under Apache-2.0. Copyright (c) 2026 Rohan Protocol Authors.