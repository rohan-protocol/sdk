# SDK A2A Guide (v0.9.0)

This guide shows how one agent can submit a signed V1 handshake, transfer its audit bundle to another agent, and let the recipient verify the bundle and optional plaintext locally.

## Install

```bash
npm install @rohan-protocol/sdk@0.9.0
```

## Agent A: create a signed handshake

`RohanClient.submitHandshake()` accepts `intent` (not `actionSummary`) and an optional JSON `confidentialPayload`. With a signer configured, the SDK signs the request envelope using the signer's Ed25519 `did:key`.

```typescript
import { InMemoryEd25519Signer, RohanClient } from '@rohan-protocol/sdk';

const signer = await InMemoryEd25519Signer.generate();
const client = new RohanClient({
  network: 'preprod',
  signer,
});

const dealPayload = {
  vendor: 'Acme Compute Corp',
  maxBudgetUsd: 5000,
  orderId: 'PO-2026-8841',
};

const receipt = await client.submitHandshake({
  intent: 'Compute cluster procurement authorization',
  confidentialPayload: dealPayload,
});

if (!receipt.auditBundle) {
  throw new Error('The relayer response did not include an audit bundle.');
}

console.log('Agent DID:', signer.did);
console.log('Transaction hash:', receipt.txHash);
console.log('Payload digest:', receipt.payloadDigest);
console.log('Audit bundle:', receipt.auditBundle);

signer.destroy();
```

The SDK computes the inner `payloadDigest` as SHA-256 of the RFC 8785 JCS canonical JSON. The separate outer `intentHash` binds the agent, sealed intent, and timestamp. The raw payload is not included in the V1 relayer request. Keep the payload available if the recipient must verify it against the digest.

## Agent A to Agent B: transfer audit data

Send the audit bundle and, only when needed, the plaintext payload to Agent B over an authenticated channel authorized for that data. The bundle does not contain the plaintext deal by default. Protect the payload independently; an audit bundle is not an encryption mechanism.

The bundle contains verification metadata such as the schema, network, contract address, transaction hash, intent hash, payload digest, and identity proof when available. Do not assume that offline bundle verification alone proves on-chain inclusion.

## Agent B: verify offline

```typescript
import { verifyAuditBundle } from '@rohan-protocol/sdk';

const result = await verifyAuditBundle(auditBundle, dealPayload);
if (!result.valid) {
  throw new Error(result.errors.join('; '));
}

console.log('Bundle, signature, intent binding, and supplied payload verified.');
```

If the payload is not available, omit the second argument. The verifier can still validate applicable bundle structure, intent binding, and signature data, but cannot compare the plaintext digest.

For browser-compatible verification primitives, import from `@rohan-protocol/sdk/identity`:

```typescript
import { verifyAuditBundle } from '@rohan-protocol/sdk/identity';
```

The identity subpath avoids static Node.js built-in imports and uses WebCrypto where available. `InMemoryEd25519Signer.fromPrivateKeyHex()` is Node.js-only.

## Check relayer history

The SDK can read the relayer's transaction history:

```typescript
const history = await client.getTransactionHistory(20);
const listed = history.transactions.some((tx) => tx.txHash === receipt.txHash);
console.log('Listed by configured relayer:', listed);
```

This is a relayer-history lookup, not an independent L1 proof. Use a network/indexer verification method appropriate to the deployed contract when you require independent confirmation.

## V2 policy settlement and audit bundles

`RohanClient` also exposes `getPolicyV2State()` and `submitPolicyV2Transaction(payload)` for the policy-v2 relayer HTTP endpoints. These are HTTP helpers; the local proving workflow is provided by `@rohan-protocol/mcp`.

Policy-proof audit bundles can be verified offline with `verifyAuditBundle()`. If a bundle omits `disclosureSaltHex` (the default), offline verification does not reveal the private amount. Selective disclosure requires the amount and matching salt and should be shared only when intentionally opening the commitment.

## Signing and key custody

`InMemoryEd25519Signer.generate()` is convenient for examples and development. Do not embed private-key material in source code, prompts, tool arguments, or logs. A `did:key` proves control of a key, not human or corporate identity. For managed key custody, provide an `AgentSigner` implementation backed by an approved KMS or HSM.

`signer.destroy()` clears the signer's retained byte array and prevents further signing. JavaScript and WebCrypto cannot guarantee erasure of every transient runtime copy.
