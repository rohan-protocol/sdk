# Quickstart (v0.9.1)

Use the local stdio MCP when the MCP server should run on the same host as the client. The SDK and MCP default to the Midnight `preprod` network and the configured Rohan relayer. Live settlement requires the relayer and network to be available.

## Install or run the MCP server

Requires Node.js 20 or later.

```bash
npx -y --package @rohan-protocol/mcp@0.9.1 rohan-shield
```

Add this stdio server entry to Claude Desktop, Cursor, or another compatible MCP client:

```json
{
  "mcpServers": {
    "rohan-shield": {
      "command": "npx",
      "args": ["-y", "--package", "@rohan-protocol/mcp@0.9.1", "rohan-shield"]
    }
  }
}
```

On first startup, the MCP provisions an Ed25519 identity at `~/.rohan/agent-identity.json`. On POSIX systems the directory and file permissions are `0700` and `0600`. Set `ROHAN_AGENT_PRIVATE_KEY` only when intentionally overriding that identity; use a protected environment or secret manager.

Useful local setup commands:

```bash
npx -y --package @rohan-protocol/mcp@0.9.1 rohan-shield init
npx -y --package @rohan-protocol/mcp@0.9.1 rohan-shield status
npx -y --package @rohan-protocol/mcp@0.9.1 rohan-shield --help
```

## Run a local policy proof dry run

The CLI exposes local proving in dry-run mode only. It proves and binds a policy transaction but does not submit it to the relayer.

```bash
npx -y --package @rohan-protocol/mcp@0.9.1 rohan-shield prove --dry-run --warm
```

For a confidential value, set `ROHAN_SECRET_*` in the local MCP host environment using your normal secret-management mechanism, then reference the variable by name:

```text
rohan-shield prove --dry-run --secret-env ROHAN_SECRET_BUDGET
```

The CLI defaults to the range `10000..100000` and amount `42500` when no value source is supplied. For tool use through MCP, call `rohan_prove_policy_handshake` with `actionSummary`, `publicMin`, `publicMax`, and exactly one of `secretEnvVar` or `secretAmount`. Prefer `secretEnvVar` when the raw value should not be included in model-visible tool arguments. The local process still handles the secret.

A first run may download the pinned SRS parameters if they are not cached. Configure `ROHAN_ZK_CACHE_DIR` to use a different cache path.

## Submit a confidential handshake with the SDK

```bash
npm install @rohan-protocol/sdk@0.9.1
```

```typescript
import {
  InMemoryEd25519Signer,
  RohanClient,
  verifyAuditBundle,
} from '@rohan-protocol/sdk';

const signer = await InMemoryEd25519Signer.generate();
const client = new RohanClient({ network: 'preprod', signer });
const payload = { vendor: 'Acme', budget: 5000 };

const receipt = await client.submitHandshake({
  intent: 'Procurement authorization',
  confidentialPayload: payload,
});

if (receipt.auditBundle) {
  const result = await verifyAuditBundle(receipt.auditBundle, payload);
  if (!result.valid) throw new Error(result.errors.join('; '));
}

signer.destroy();
```

## Verify an audit bundle

Offline verification checks bundle structure, supported intent binding and signature data, and optionally the plaintext digest. It does not independently prove that the transaction was included on-chain.

```bash
npx -y --package @rohan-protocol/mcp@0.9.1 rohan-shield verify ./audit-bundle.json
```

For a policy-proof bundle, add `--online` to check the policy-v2 commitment through the configured relayer or an `--indexer-url`. A disclosure check additionally requires the amount and an opening salt from a bundle created with `includeDisclosureSalt: true` or `--salt-hex`.

## Local stdio vs hosted Remote MCP

Local stdio runs the MCP process on your machine and uses its local identity and environment. The hosted endpoint at `https://api.rohanprotocol.network/mcp` is a separate service and trust boundary; do not assume that its data handling is identical to local stdio.

The local server reads `ROHAN_RELAYER_URL`, `ROHAN_NETWORK`, `ROHAN_CONTRACT_ADDRESS`, `ROHAN_POLICY_V2_CONTRACT_ADDRESS`, `ROHAN_AGENT_PRIVATE_KEY`, `ROHAN_API_KEY`, and `ROHAN_ZK_CACHE_DIR` when configured.
