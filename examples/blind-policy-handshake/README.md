# Blind Policy Handshake (`v0.9.0` — ZKIR v3)

Demonstrates **client-side PLONK range proving (`k=9`, no Docker)** with `@rohan-protocol/mcp@0.9.0` and `@rohan-protocol/sdk@0.9.0`:

1. Keeps the secret budget (`ROHAN_SECRET_BUDGET=25000`) strictly inside local environment variables (`secretEnvVar`) — never passed in tool arguments.
2. Proves `10000 <= secret <= 50000` in a local Node.js worker thread (`rohan_prove_policy_handshake`) and binds the `4.36 KB` `FinalizedTransaction`.
3. Relayer sponsors `$tDUST` on Midnight Preprod (`68c4804c87b04e78846ff62769b289e2d2920d2cce5b1f087e6d2d32f6ce388a`).
4. Counterpart verifies `audit-bundle.json` offline (`verifyAuditBundle`) and against on-chain `settled_intents` (`rohan-shield verify --online`).

## Run in 60 seconds

```bash
cd examples/blind-policy-handshake
npm install

# 1. Local zero-network ZK proof dry run (~1.4–3.1s, caches 97 KB SRS once)
npm run dry-run

# 2. Live Midnight Preprod settlement (gasless via Rohan Relayer)
ROHAN_SECRET_BUDGET=25000 npm start

# 3. Counterpart on-chain verification
npx -y --package=@rohan-protocol/mcp@0.9.0 rohan-shield verify ./audit-bundle.json --online

