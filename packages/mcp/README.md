# @rohan-protocol/mcp (v0.9.0)

Local stdio Model Context Protocol server and `rohan-shield` CLI for signed handshake commitments, client-side ZKIR v3 policy proofs, ledger reads, and audit verification.

## Install and configure

Run the MCP server with Node.js 20 or later:

```bash
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield
```

With no CLI arguments, `rohan-shield` starts the MCP JSON-RPC server over stdio. On first startup it provisions an Ed25519 identity at `~/.rohan/agent-identity.json`; on POSIX systems the directory and file permissions are `0700` and `0600`.

Example Claude Desktop or Cursor configuration:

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

`ROHAN_AGENT_PRIVATE_KEY`, if set, overrides the local keystore. It must contain a 32-byte Ed25519 seed as 64 hexadecimal characters (an optional `0x` prefix is accepted). Never put private keys in tool arguments, prompts, source control, or logs. A `did:key` proves control of a key, not real-world identity.

## MCP tools

The server exposes six tools with MCP annotations and usage guidance:

| Tool | Purpose |
| --- | --- |
| `rohan_execute_handshake` | Submit a signed confidential digest handshake, or locally preview one with `dryRun: true`. The legacy `rohan_zk_handshake` name is accepted. |
| `rohan_prove_policy_handshake` | Generate a local ZKIR v3 PLONK range proof for `publicMin <= secretAmount <= publicMax`, bind it to a transaction, and submit it for relayer-sponsored settlement. |
| `rohan_get_ledger_state` | Read current contract state from the relayer. |
| `rohan_get_transaction_history` | Read settlement history; `limit` defaults to 10 and is capped at 50. |
| `rohan_verify_commitment` | Verify a plaintext digest or `RohanAuditBundle` locally. |
| `rohan_get_agent_status` | Report local identity metadata, configured contracts, and relayer reachability. |

The `rohan://identity` resource returns identity and network metadata, but never private key material.

## Client-side policy proofs

`rohan_prove_policy_handshake` uses the bundled `rohan_policy_v2` ZKIR v3 circuit (`k=9`) in a Node.js worker thread; no Docker proof server is used. It accepts exactly one confidential value source:

* `secretEnvVar`: a local environment variable name matching `^ROHAN_SECRET_[A-Z0-9_]{1,48}$`. Prefer this to keep the value out of model-visible tool arguments.
* `secretAmount`: a uint64 decimal string supplied directly as a tool argument.

The prover verifies the bundled contract, key, and ZKIR assets against `manifest.sha256.json`. The `bls_midnight_2p9` SRS is downloaded from `srs.midnight.network` only when absent from the cache, then checked against its pinned byte length and SHA-256. The default cache is `~/.cache/rohan/zk-v9`; `ROHAN_ZK_CACHE_DIR` changes it.

Set `dryRun: true` to run proving and transaction binding without submitting to the relayer. Live submissions can retry up to two times after `409 STALE_CONTRACT_STATE`, using refreshed contract state. Progress notifications are emitted when the MCP client supplies a progress token.

By default, the tool omits `disclosureSaltHex`. Set `includeDisclosureSalt: true` only when an auditor needs a selective-disclosure opening; sharing the salt can permit brute-forcing narrow public ranges.

## CLI

```text
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield init
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield status
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield prove --dry-run [--warm] [--min N] [--max N] [--amount N | --secret-env ROHAN_SECRET_NAME] [--json]
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield verify <audit-bundle.json> [--online | --offline] [--relayer-url URL | --indexer-url URL] [--amount N | --secret-env ROHAN_SECRET_NAME] [--salt-hex HEX] [--json]
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield verify <payload.json> <audit-bundle.json|sha256-digest>
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield --help
```

`prove` requires `--dry-run`; it performs local proving and binding and sends no transaction. A successful dry run exits with status 0, runtime errors with 1, invalid arguments with 2, and policy violations with 3. Live policy settlement is available through the MCP tool.

The `verify <audit-bundle.json>` form performs offline bundle verification by default. `--online` checks the policy-v2 chain state through the relayer or the specified indexer. Use `--salt-hex` or a bundle created with `includeDisclosureSalt: true` when checking a policy-proof disclosure.

## Environment variables

| Variable | Purpose |
| --- | --- |
| `ROHAN_RELAYER_URL` | Relayer handshake URL; defaults to `https://api.rohanprotocol.network/api/v1/handshake`. |
| `ROHAN_NETWORK` | `preprod`, `testnet`, or `mainnet`; defaults to `preprod`. |
| `ROHAN_CONTRACT_ADDRESS` | V1 contract address; defaults to the configured Preprod contract. |
| `ROHAN_POLICY_V2_CONTRACT_ADDRESS` | Policy-v2 contract address; defaults to the configured Preprod policy contract. |
| `ROHAN_AGENT_PRIVATE_KEY` | Optional 64-hex-character Ed25519 seed overriding the local keystore. |
| `ROHAN_API_KEY` | Optional relayer API key. |
| `ROHAN_ZK_CACHE_DIR` | Optional directory for the pinned ZK SRS cache. |
| `ROHAN_SECRET_*` | Local uint64 values referenced by `secretEnvVar` or `--secret-env`. |

## Source, registries, and license

* **Source:** [GitHub repository](https://github.com/rohan-protocol/sdk)
* **Registries:** [Official MCP Registry](https://registry.modelcontextprotocol.io/) (`io.github.rohan-protocol/mcp`), [Glama](https://glama.ai/mcp/servers/rohan-protocol/sdk), [MCP Rush](https://mcprush.com/to/rohan-protocol-mcp?ref=badge)
* **License:** Apache-2.0
