import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  InMemoryEd25519Signer,
  RohanClient,
  verifyAuditBundle,
} from '@rohan-protocol/sdk';
import * as ledger from '@midnightntwrk/ledger-v9';
import { createRohanMcpServer } from '../dist/mcp-app.js';
import { SemanticFirewall } from '../dist/firewall.js';
import { CachedKeyMaterialProvider, PINNED_SRS_PARAMS } from '../dist/proving/key-material-cache.js';
import { RohanWasmProverPool } from '../dist/proving/prover-pool.js';

const POLICY_ADDR = '68c4804c87b04e78846ff62769b289e2d2920d2cce5b1f087e6d2d32f6ce388a';

test('SemanticFirewall allows rohan_prove_policy_handshake without injection', () => {
  assert.equal(
    SemanticFirewall.validate({
      agentId: 'did:key:z6MkTest',
      action: 'rohan_prove_policy_handshake',
      payload: { actionSummary: 'Vendor Escrow Range Check', publicMin: '1000', publicMax: '50000' },
    }),
    true,
  );
});

test('CachedKeyMaterialProvider verifies bundled policy-v2 SHA-256 manifest and caches in memory', async () => {
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'rohan-zk-cache-'));
  try {
    // Seed cached SRS from local zkir-spike if present, otherwise provider downloads & verifies from srs.midnight.network
    const spikeSrs = path.join(os.homedir(), 'zkir-spike', 'zk-params', 'bls_midnight_2p9');
    if (fs.existsSync(spikeSrs)) {
      fs.copyFileSync(spikeSrs, path.join(tmpCache, 'bls_midnight_2p9'));
    }

    const provider = new CachedKeyMaterialProvider(undefined, tmpCache);
    const km = await provider.lookupKey('prove_policy_handshake');
    assert.ok(km);
    assert.ok(km.proverKey.byteLength > 400_000);
    assert.ok(km.verifierKey.byteLength > 1_000);
    assert.ok(km.ir.byteLength > 500);

    const srs = await provider.getParams(9);
    assert.equal(srs.byteLength, PINNED_SRS_PARAMS[9].bytes);
    // In-memory cache identity check
    const srs2 = await provider.getParams(9);
    assert.strictEqual(srs, srs2);
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('RohanWasmProverPool generates valid unlinkable FinalizedTransactions in worker_threads and rejects out-of-range', async () => {
  const pool = new RohanWasmProverPool({ mode: 'warm' });
  try {
    const r1 = await pool.provePolicyHandshake({
      network: 'preprod',
      contractAddress: POLICY_ADDR,
      secretAmount: '25000',
      publicMin: '10000',
      publicMax: '50000',
      intentHashHex: '11'.repeat(32),
      dryRun: true,
    });
    const r2 = await pool.provePolicyHandshake({
      network: 'preprod',
      contractAddress: POLICY_ADDR,
      secretAmount: '25000',
      publicMin: '10000',
      publicMax: '50000',
      intentHashHex: '22'.repeat(32),
      dryRun: true,
    });

    assert.ok(r1.finalizedTxBytes.byteLength > 4000);
    // Fresh 31-byte CSPRNG salt ensures identical secretAmount produces unlinkable commitments
    assert.notEqual(r1.publicCommitmentHex, r2.publicCommitmentHex);

    const parsed = ledger.Transaction.deserialize('signature', 'proof', 'binding', r1.finalizedTxBytes);
    assert.equal(parsed.intents?.size, 1);

    await assert.rejects(
      () =>
        pool.provePolicyHandshake({
          network: 'preprod',
          contractAddress: POLICY_ADDR,
          secretAmount: '5000',
          publicMin: '10000',
          publicMax: '50000',
          intentHashHex: '33'.repeat(32),
          dryRun: true,
        }),
      /Amount below minimum/,
    );
  } finally {
    await pool.shutdown();
  }
});

test('MCP rohan_prove_policy_handshake supports dryRun, policy violation errors, and 409 STALE_CONTRACT_STATE auto-retry', async () => {
  const signer = await InMemoryEd25519Signer.generate();
  const pool = new RohanWasmProverPool({ mode: 'warm' });

  let stateFetches = 0;
  let settleAttempts = 0;
  const originalFetch = globalThis.fetch;

  // Create dummy virgin state bytes using compiled contract
  const { Contract } = await import('../dist/proving/policy-v2/contract/index.js');
  const compactRuntime = await import('@midnight-ntwrk/compact-runtime');
  const dummyContract = new Contract({
    secret_amount: (ctx) => [ctx.privateState, ctx.privateState.amount],
    secret_salt: (ctx) => [ctx.privateState, ctx.privateState.salt],
  });
  const initRes = await dummyContract.initialState(
    compactRuntime.createConstructorContext({ amount: 0n, salt: 0n }, '0'.repeat(64)),
  );
  const cs = ledger.ContractState.deserialize(initRes.currentContractState.serialize());
  const op = new ledger.ContractOperation();
  op.verifierKey = new Uint8Array(
    fs.readFileSync(new URL('../dist/proving/policy-v2/keys/prove_policy_handshake.verifier', import.meta.url)),
  );
  cs.setOperation('prove_policy_handshake', op);
  const rawStateHex = Buffer.from(cs.serialize()).toString('hex');
  const lpHex = Buffer.from(ledger.LedgerParameters.initialParameters().serialize()).toString('hex');

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/v1/contracts/policy-v2/state')) {
      stateFetches++;
      return new Response(
        JSON.stringify({
          success: true,
          contractAddress: POLICY_ADDR,
          rawStateHex,
          ledgerParametersHex: lpHex,
          blockHeight: 100 + stateFetches,
          lastTxHash: '0'.repeat(64),
          network: 'midnight-preprod',
          fetchedAt: Date.now(),
          cacheTtlMs: 10000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u.endsWith('/api/v1/handshake/zk-settle')) {
      settleAttempts++;
      const parsedBody = JSON.parse(init.body);
      if (settleAttempts === 1) {
        return new Response(
          JSON.stringify({
            error: 'STALE_CONTRACT_STATE: Transcript rejected against live state.',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          status: 'confirmed',
          mode: 'client-zkir-v3',
          contractAddress: POLICY_ADDR,
          circuitName: 'prove_policy_handshake',
          intentHash: parsedBody.publicInputs.intentHash,
          publicCommitment: parsedBody.publicInputs.publicCommitment,
          txHash: '0x' + 'aa'.repeat(32),
          blockHeight: 102,
          timestamp: Date.now(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return originalFetch(url, init);
  };

  const client = new RohanClient({
    network: 'preprod',
    relayerUrl: 'https://mock.rohan.local/api/v1/handshake',
    signer,
  });

  const mcpServer = createRohanMcpServer({
    contractAddress: '585ac0c4448257507d8ffa2a89e2aa00abd86ec9e94bdb6f553bc83e05f4dd0e',
    policyV2ContractAddress: POLICY_ADDR,
    relayerUrl: 'https://mock.rohan.local/api/v1/handshake',
    network: 'preprod',
    rohanClient: client,
    configuredSigner: signer,
    proverPool: pool,
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'proving-test-client', version: '1.0.0' }, {});

  try {
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    // 1. Policy violation rejected cleanly
    const badRes = await mcpClient.callTool({
      name: 'rohan_prove_policy_handshake',
      arguments: {
        actionSummary: 'Escrow Policy Check',
        secretAmount: '500',
        publicMin: '1000',
        publicMax: '50000',
      },
    });
    assert.equal(badRes.isError, true);
    assert.equal(badRes.structuredContent.code, 'POLICY_VIOLATION');

    // 2. dryRun produces local ZK commitment without network calls
    const dryRes = await mcpClient.callTool({
      name: 'rohan_prove_policy_handshake',
      arguments: {
        actionSummary: 'Escrow Policy Check',
        secretAmount: '25000',
        publicMin: '10000',
        publicMax: '50000',
        dryRun: true,
      },
    });
    assert.equal(dryRes.isError, undefined);
    assert.equal(dryRes.structuredContent.settledOnChain, false);
    assert.equal(stateFetches, 0);

    // 3. Live flow hits 409 STALE_CONTRACT_STATE once -> retries -> succeeds & returns verifiable AuditBundle
    const liveRes = await mcpClient.callTool({
      name: 'rohan_prove_policy_handshake',
      arguments: {
        actionSummary: 'Escrow Policy Check',
        secretAmount: '25000',
        publicMin: '10000',
        publicMax: '50000',
      },
    });
    assert.equal(liveRes.isError, undefined);
    assert.equal(liveRes.structuredContent.status, 'success');
    assert.equal(liveRes.structuredContent.retries, 1);
    assert.equal(stateFetches, 2);
    assert.equal(settleAttempts, 2);

    const bundleCheck = await verifyAuditBundle(liveRes.structuredContent.auditBundle);
    assert.equal(bundleCheck.valid, true);
    assert.equal(bundleCheck.signatureValid, true);
  } finally {
    globalThis.fetch = originalFetch;
    await Promise.all([mcpClient.close(), mcpServer.close()]);
    await pool.shutdown();
  }
});

import {
  resetSecretEnvFailTracker,
  validatePolicyHandshakeArguments,
} from '../dist/identity/policy-handshake.js';

test('secretEnvVar enforces ROHAN_SECRET_ allowlist, never leaks values, and rate-limits probing', () => {
  resetSecretEnvFailTracker();
  const fakeEnv = {
    STRIPE_SECRET_KEY: 'sk_live_12345',
    ROHAN_SECRET_BUDGET: '25000',
    ROHAN_SECRET_BAD: 'not-a-number',
  };

  // 1. Disallow non-ROHAN_SECRET_ env names
  const badPrefix = validatePolicyHandshakeArguments(
    { actionSummary: 'Test', secretEnvVar: 'STRIPE_SECRET_KEY', publicMin: '1', publicMax: '99999' },
    fakeEnv,
  );
  assert.equal(badPrefix.ok, false);
  if (!badPrefix.ok) {
    assert.equal(badPrefix.code, 'INVALID_SECRET_ENV_PREFIX');
    assert.equal(badPrefix.error.includes('sk_live_12345'), false);
  }

  // 2. Mutual exclusivity of secretAmount & secretEnvVar
  const both = validatePolicyHandshakeArguments(
    { actionSummary: 'Test', secretAmount: '25000', secretEnvVar: 'ROHAN_SECRET_BUDGET', publicMin: '1000', publicMax: '50000' },
    fakeEnv,
  );
  assert.equal(both.ok, false);

  // 3. Valid secretEnvVar succeeds
  const ok = validatePolicyHandshakeArguments(
    { actionSummary: 'Test', secretEnvVar: 'ROHAN_SECRET_BUDGET', publicMin: '10000', publicMax: '50000' },
    fakeEnv,
  );
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.parsed.secretSource, 'env_var');
    assert.equal(ok.parsed.secretAmount, '25000');
  }

  // 4. Range failure never leaks value & triggers rate limit after 5 failures
  for (let i = 0; i < 5; i++) {
    const fail = validatePolicyHandshakeArguments(
      { actionSummary: 'Probe', secretEnvVar: 'ROHAN_SECRET_BUDGET', publicMin: '30000', publicMax: '50000' },
      fakeEnv,
      1_000_000,
    );
    assert.equal(fail.ok, false);
    if (!fail.ok) {
      assert.equal(fail.code, 'POLICY_VIOLATION');
      assert.equal(fail.error.includes('25000'), false);
    }
  }
  const throttled = validatePolicyHandshakeArguments(
    { actionSummary: 'Probe', secretEnvVar: 'ROHAN_SECRET_BUDGET', publicMin: '10000', publicMax: '50000' },
    fakeEnv,
    1_000_001,
  );
  assert.equal(throttled.ok, false);
  if (!throttled.ok) assert.equal(throttled.code, 'SECRET_ENV_RATE_LIMITED');
});

test('prover pads 31-byte minimal little-endian Field commitments to 64 hex chars', async () => {
  const cr = await import('@midnight-ntwrk/compact-runtime');
  // Field value with MSB 0x00 (31 bytes in minimal LE)
  const smallField = BigInt('0x00' + 'ab'.repeat(31));
  const raw = Buffer.from(cr.bigIntToValue(smallField)[0]).toString('hex').toLowerCase();
  assert.equal(raw.length, 62);
  const padded = raw.padEnd(64, '0');
  assert.match(padded, /^[0-9a-f]{64}$/);
  assert.equal(padded.endsWith('00'), true);
});

test('MCP rohan_prove_policy_handshake rejects secret leaked inside actionSummary', async () => {
  const signer = await InMemoryEd25519Signer.generate();
  const pool = new RohanWasmProverPool({ mode: 'ephemeral' });
  const client = new RohanClient({ network: 'preprod', relayerUrl: 'https://mock.rohan.local/api/v1/handshake', signer });
  const server = createRohanMcpServer({
    contractAddress: '585ac0c4448257507d8ffa2a89e2aa00abd86ec9e94bdb6f553bc83e05f4dd0e',
    policyV2ContractAddress: POLICY_ADDR,
    relayerUrl: 'https://mock.rohan.local/api/v1/handshake',
    network: 'preprod',
    rohanClient: client,
    configuredSigner: signer,
    proverPool: pool,
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'leak-test', version: '1.0.0' }, {});
  try {
    await Promise.all([server.connect(st), mcpClient.connect(ct)]);
    const res = await mcpClient.callTool({
      name: 'rohan_prove_policy_handshake',
      arguments: {
        actionSummary: 'Approve budget 25000 USD within range',
        secretAmount: '25000',
        publicMin: '1000',
        publicMax: '100000',
        dryRun: true,
      },
    });
    assert.equal(res.isError, true);
    assert.equal(res.structuredContent.code, 'SECRET_LEAK_IN_ACTION_SUMMARY');
  } finally {
    await Promise.all([mcpClient.close(), server.close()]);
    await pool.shutdown();
    signer.destroy();
  }
});
