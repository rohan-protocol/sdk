# Architecture and Security Model (v0.9.1)

Rohan Protocol separates local input processing and signing from relayer submission and Midnight ledger settlement. The SDK and MCP provide two different workflows: V1 digest handshakes and V2 numeric policy proofs.

## V1: confidential digest handshake

1. The caller supplies a public `actionSummary` and, optionally, a JSON `confidentialPayload`.
2. The SDK canonicalizes the payload using RFC 8785 JCS and computes `payloadDigest = SHA-256(UTF-8(JCS(confidentialPayload)))` locally.
3. The client creates an outer `intentHash` binding the agent, sealed summary, and timestamp. This is separate from the inner payload digest.
4. When a signer is configured, an Ed25519 `did:key` identity signs the request envelope.
5. The client sends the commitment and request envelope to the configured relayer. The raw `confidentialPayload` is not part of the V1 relayer request.

`rohan_execute_handshake` supports `dryRun: true` to run local checks and create a commitment without making a relayer submission.

## V2: local ZKIR policy proof

1. The MCP tool validates the public action label and uint64 bounds, then obtains the secret from either `secretAmount` or a local variable named by `secretEnvVar`.
2. The value is evaluated in a Node.js worker thread using the bundled `rohan_policy_v2` ZKIR v3 circuit (`k=9`). The secret is not intentionally included in the proof-submission request.
3. The client fetches the policy contract state, creates the proof, and binds it into a finalized transaction.
4. For a live request, the client sends the finalized transaction and signed request data to the configured relayer for settlement. On `STALE_CONTRACT_STATE`, it refreshes state and retries up to two times.

`dryRun: true` stops before relayer settlement. If the SRS cache is empty, the prover may still fetch the pinned SRS parameters; a cold-cache dry run is therefore not guaranteed to be network-silent.

## Trust boundaries and data handling

| Component | Responsibility | Boundary |
| --- | --- | --- |
| MCP host and local process | Supplies tool inputs, environment variables, identity, and local worker execution. | `secretEnvVar` keeps the raw value out of tool arguments but the MCP process and host can access it. Host logging, model-provider behavior, OS access, and extensions are outside the SDK's control. |
| SDK / local prover | Canonicalizes and hashes V1 payloads, signs request envelopes, and constructs V2 proofs and transactions. | JavaScript runtime copies may remain in memory; buffer clearing is best effort, not guaranteed cryptographic erasure. |
| Configured relayer | Receives V1 commitments or V2 proof-bound settlement requests and coordinates submission. | Availability, sponsorship, quotas, logging, and service policy depend on the relayer operator and configuration. |
| Midnight network | Records settled contract state. | Public inputs and commitments submitted for settlement should be treated as public ledger data. Offline cryptographic verification alone does not establish ledger inclusion. |

## Policy artifact integrity

The MCP build bundles the policy-v2 contract code, prover and verifier keys, and ZKIR circuit files. `manifest.sha256.json` pins the bundled files by size and SHA-256; the local key-material provider verifies them before use.

The `bls_midnight_2p9` SRS parameters are separately pinned by byte length and SHA-256. They are fetched from `https://srs.midnight.network/bls_midnight_2p9` on a cache miss, verified before use, and stored under `~/.cache/rohan/zk-v9` by default. `ROHAN_ZK_CACHE_DIR` changes the cache location.

These integrity checks verify packaged bytes against their manifest and pinned digest; they do not by themselves establish that a circuit, proving system, deployment, relayer, or build process has been independently audited.

## Identity and selective disclosure

An Ed25519 `did:key` proves control of a corresponding key, not civil identity, KYC, or corporate authorization. `ROHAN_AGENT_PRIVATE_KEY` overrides the locally provisioned identity and must be kept in a secret store. On first startup, the MCP creates `~/.rohan/agent-identity.json` with restrictive POSIX permissions.

Policy-proof bundles omit `disclosureSaltHex` by default. The `includeDisclosureSalt` option is an explicit opt-in for an auditor who needs to verify an opening. Sharing the salt can allow brute-force checks over a narrow public range.

## Operational configuration

The MCP defaults to `preprod` and supports `ROHAN_RELAYER_URL`, `ROHAN_NETWORK`, `ROHAN_CONTRACT_ADDRESS`, `ROHAN_POLICY_V2_CONTRACT_ADDRESS`, `ROHAN_AGENT_PRIVATE_KEY`, `ROHAN_API_KEY`, and `ROHAN_ZK_CACHE_DIR`. The root V1 and policy-v2 contract defaults are configuration defaults; verify current deployment and relayer status before relying on live settlement.
