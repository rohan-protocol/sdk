# API and MCP Tool Reference (v0.9.0)

This reference describes `@rohan-protocol/mcp@0.9.0` and the public client methods in `@rohan-protocol/sdk@0.9.0`. Local Stdio MCP runs the tool implementation on the host. The separately hosted Remote HTTP MCP endpoint (`https://api.rohanprotocol.network/mcp`) has a different trust boundary.

## Data and trust boundaries

For V1 digest handshakes, the client canonicalizes `confidentialPayload` with RFC 8785 JCS and computes its SHA-256 `payloadDigest` locally. The payload itself is not included in the relayer request. The outer `intentHash` is a distinct commitment; it is not interchangeable with `payloadDigest`.

For V2 policy proofs, the numeric secret is evaluated in a local Node.js worker. Prefer `secretEnvVar` to avoid placing the value in model-visible tool arguments. The MCP process still reads and handles that value locally. Live settlement sends a proof-bound finalized transaction and signed request to the configured relayer.

## MCP tools

The server exposes six annotated tools. `rohan://identity` is a read-only resource containing identity and network metadata, not private key material.

### `rohan_execute_handshake`

Creates a signed V1 handshake and submits it to the relayer. Set `dryRun: true` only for a requested preview; the preview performs local checks and commitment generation but does not submit a settlement request.

| Argument | Required | Description |
| --- | --- | --- |
| `actionSummary` | Yes | Non-empty, public high-level action label. Keep confidential values out. |
| `agentId` | No | Agent DID. Defaults to the configured signer's DID; if supplied, it must match. |
| `confidentialPayload` | No | JSON object canonicalized and hashed locally. |
| `counterpartyId` | No | Counterparty identifier. |
| `dryRun` | No | Boolean; defaults to `false`. |
| `intent` | No | Deprecated alias; `actionSummary` is still required. |

Example:

```json
{
  "actionSummary": "Procurement authorization",
  "confidentialPayload": {
    "vendor": "Acme",
    "budget": 5000
  }
}
```

### `rohan_prove_policy_handshake`

Proves the inclusive uint64 range `publicMin <= secret <= publicMax` with the bundled `rohan_policy_v2` ZKIR v3 circuit (`k=9`), then submits a bound transaction for settlement unless `dryRun` is true.

| Argument | Required | Description |
| --- | --- | --- |
| `actionSummary` | Yes | Non-empty public action label; do not include secret values. |
| `publicMin`, `publicMax` | Yes | Inclusive uint64 bounds as decimal strings. |
| `secretEnvVar` or `secretAmount` | Exactly one | Local environment variable name matching `^ROHAN_SECRET_[A-Z0-9_]{1,48}$`, or a uint64 decimal string. |
| `agentId`, `counterpartyId` | No | Agent DID and counterparty identifier. |
| `contractAddress` | No | Optional 64-hex-character policy contract address. |
| `dryRun` | No | Prove and bind locally without relayer settlement. A cold SRS cache may require a verified parameter download. |
| `includeDisclosureSalt` | No | Defaults to false. Opt-in only when an auditor needs an opening; sharing the salt can expose narrow ranges to brute-force checks. |

The tool automatically retries up to two times after `409 STALE_CONTRACT_STATE`, fetching fresh contract state before re-proving. When the MCP client supplies a progress token, the tool emits progress notifications.

### Read and verification tools

| Tool | Purpose |
| --- | --- |
| `rohan_get_ledger_state` | Reads the current V1 ledger state through the relayer. |
| `rohan_get_transaction_history` | Reads settlement history; `limit` defaults to 10 and is capped at 50. |
| `rohan_verify_commitment` | Locally verifies a plaintext payload against its inner digest, or verifies a `RohanAuditBundle`. An offline verification result is not proof of on-chain inclusion. |
| `rohan_get_agent_status` | Reports active identity metadata, configured contracts, and relayer reachability. |

## CLI

The CLI is installed with the MCP package:

```bash
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield init
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield status
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield prove --dry-run [--warm] [--min N] [--max N] [--amount N | --secret-env ROHAN_SECRET_NAME] [--json]
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield verify <audit-bundle.json> [--online | --offline] [--relayer-url URL | --indexer-url URL] [--amount N | --secret-env ROHAN_SECRET_NAME] [--salt-hex HEX] [--json]
npx -y --package @rohan-protocol/mcp@0.9.0 rohan-shield verify <payload.json> <audit-bundle.json|sha256-digest>
```

`prove` requires `--dry-run`; live V2 settlement is available through the MCP tool. `verify <bundle> --online` checks the on-chain policy-v2 commitment for a policy-proof bundle. For selective disclosure, supply the amount and the matching salt; bundles omit the salt unless it was explicitly requested when creating the proof.

## SDK and relayer endpoints

`RohanClient` provides these HTTP operations using the configured relayer origin:

| Method | HTTP endpoint | Purpose |
| --- | --- | --- |
| `submitHandshake()` | `POST /api/v1/handshake` | Submit a V1 handshake commitment. |
| `getLedgerState()` | `GET /api/v1/ledger-state` | Read current V1 ledger state. |
| `getTransactionHistory(limit?)` | `GET /api/v1/transactions?limit=...` | Read settlement history; limit is clamped to 1-50. |
| `getPolicyV2State()` | `GET /api/v1/contracts/policy-v2/state` | Fetch raw policy-v2 state and ledger parameters. |
| `submitPolicyV2Transaction(payload)` | `POST /api/v1/handshake/zk-settle` | Submit a policy-v2 finalized transaction request. |

`verifyCommitment(payload, expectedDigest)` and `verifyAuditBundle(bundle, payload?)` perform local verification.

## Configuration

| Variable | Purpose |
| --- | --- |
| `ROHAN_RELAYER_URL` | Relayer handshake URL; defaults to `https://api.rohanprotocol.network/api/v1/handshake`. |
| `ROHAN_NETWORK` | `preprod`, `testnet`, or `mainnet`; defaults to `preprod`. |
| `ROHAN_CONTRACT_ADDRESS` | Optional V1 contract address override. |
| `ROHAN_POLICY_V2_CONTRACT_ADDRESS` | Optional MCP policy-v2 contract address override. |
| `ROHAN_AGENT_PRIVATE_KEY` | Optional 32-byte Ed25519 seed as 64 hex characters; overrides the local keystore. |
| `ROHAN_API_KEY` | Optional relayer API key. Keep it in the MCP host's secret store. |
| `ROHAN_ZK_CACHE_DIR` | Optional directory for cached, integrity-checked SRS parameters. |
| `ROHAN_SECRET_*` | Local uint64 environment values referenced by `secretEnvVar` or `--secret-env`. |

## Common policy errors

| Code | Meaning and recovery |
| --- | --- |
| `INVALID_ARGUMENTS` | Check required fields, uint64 decimal syntax, and the exclusive secret source. |
| `POLICY_VIOLATION` | The local secret does not satisfy the public range. Do not echo it into prompts or logs. |
| `MISSING_SECRET_ENV` | Set the referenced `ROHAN_SECRET_*` variable in the MCP host environment. |
| `SECRET_ENV_RATE_LIMITED` | Repeated failed probes for that variable are temporarily blocked; wait before retrying. |
| `STALE_CONTRACT_STATE` | State changed before settlement; the policy tool refreshes and retries up to two times. |
| `RELAYER_BUSY` / `RATE_LIMITED` | Relayer capacity or sponsorship quota is unavailable; follow the returned `recoveryAction`. |
