# @rohan-protocol/sdk (v0.9.1)

TypeScript/JavaScript client for handshake commitments, policy-v2 relayer endpoints, Ed25519 `did:key` request signing, ledger-state reads, and `RohanAuditBundle` verification.

## Installation

```bash
npm install @rohan-protocol/sdk@0.9.1
```

The root SDK entry point has no external runtime dependencies. The package also exports `@rohan-protocol/sdk/identity` for identity, signed-envelope, audit-bundle, and canonicalization APIs. That subpath avoids static Node.js built-in imports and is suitable for browser use with WebCrypto; `InMemoryEd25519Signer.fromPrivateKeyHex()` requires Node.js crypto support.

For local ZKIR v3 PLONK policy proving in Node.js worker threads, use [`@rohan-protocol/mcp`](../mcp), which bundles the policy circuit and proving artifacts.

## Signed handshake and offline audit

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
  agentId: signer.did,
  intent: 'Procurement authorization',
  confidentialPayload: payload,
});

const audit = await verifyAuditBundle(receipt.auditBundle!, payload);
console.log(audit.valid, receipt.txHash);
signer.destroy();
```

`confidentialPayload` is canonicalized with RFC 8785 JCS and hashed locally. The payload itself is not included in the relayer request. `verifyAuditBundle()` validates the bundle and its supported signature, intent-binding, and optional plaintext-digest checks offline; it does not independently establish on-chain inclusion.

`destroy()` clears the signer's retained byte array and prevents further signing. JavaScript and WebCrypto cannot guarantee erasure of every runtime copy. A `did:key` demonstrates key control, not KYC identity.

## Policy-v2 relayer helpers

`RohanClient` exposes two policy-v2 HTTP methods:

* `getPolicyV2State()` fetches the current policy-v2 state from the configured relayer.
* `submitPolicyV2Transaction(payload)` submits a policy-v2 settlement request to the relayer.

The client also provides `getLedgerState()`, `getTransactionHistory(limit?)`, and `verifyCommitment(payload, expectedDigest)`. The last method performs local payload-digest verification using RFC 8785 JCS and SHA-256.

## License

Apache-2.0
