import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RohanClient,
  computePayloadDigest,
  verifyAuditBundle,
  type NetworkId,
  type RohanAuditBundle,
} from '@rohan-protocol/sdk';

import {
  KeystoreResolutionError,
  loadKeystoreFile,
  resolveAgentIdentity,
} from './identity/keystore.js';
import {
  POLICY_V2_DEFAULT_CONTRACT_ADDRESS,
  SECRET_ENV_NAME_REGEX,
} from './identity/policy-handshake.js';
import { ROHAN_MCP_VERSION } from './version.js';

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => process.stdout.write(line + '\n'),
  stderr: (line) => process.stderr.write(line + '\n'),
};

const UINT64_MAX = 18446744073709551615n;

function resolveConfiguredNetwork(): NetworkId {
  const raw = (process.env.ROHAN_NETWORK || 'preprod').trim().toLowerCase();
  if (raw !== 'preprod' && raw !== 'testnet' && raw !== 'mainnet') {
    throw new Error(`INVALID_CONFIGURATION: Unsupported ROHAN_NETWORK "${raw}". Expected preprod, testnet, or mainnet.`);
  }
  return raw;
}

function defaultKeystorePath(): string {
  return path.join(os.homedir(), '.rohan', 'agent-identity.json');
}

function printUsage(io: CliIo, target: 'stdout' | 'stderr' = 'stdout'): void {
  const write = io[target];
  write(`Rohan Protocol MCP & Sovereign Identity CLI (v${ROHAN_MCP_VERSION})`);
  write('');
  write('Usage:');
  write('  rohan-shield                         Start MCP server over stdio (default, no arguments)');
  write('  rohan-shield init                    Provision/verify local Ed25519 identity & print MCP config');
  write('  rohan-shield status                  Show active DID, keystore state & live relayer reachability');
  write('  rohan-shield prove --dry-run [opts]  Run local k=9 ZKIR v3 policy proof benchmark (no Docker)');
  write('  rohan-shield verify <bundle.json> [opts]');
  write('                                       Verify RohanAuditBundle (offline, --online L1 anchor, or disclosure)');
  write('  rohan-shield verify <payload.json> <bundle.json|digest>');
  write('                                       Offline cryptographic audit of payload vs bundle or SHA-256');
  write('  rohan-shield --help                  Show this help message');
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function parseUint64Arg(raw: string, label: string): bigint {
  const trimmed = raw.trim();
  if (!/^[0-9]{1,20}$/.test(trimmed)) {
    throw new Error(`INVALID_ARGUMENTS: ${label} must be an unsigned base-10 uint64 integer.`);
  }
  const val = BigInt(trimmed);
  if (val < 0n || val > UINT64_MAX) {
    throw new Error(`INVALID_ARGUMENTS: ${label} exceeds uint64 range.`);
  }
  return val;
}

function readSecretEnvUint64(envName: string): bigint {
  if (!SECRET_ENV_NAME_REGEX.test(envName)) {
    throw new Error(`INVALID_SECRET_ENV_PREFIX: "${envName}" must match /^ROHAN_SECRET_[A-Z0-9_]{1,48}$/.`);
  }
  const raw = process.env[envName];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`MISSING_SECRET_ENV: Environment variable ${envName} is not set or empty.`);
  }
  return parseUint64Arg(raw, envName);
}

async function handleInit(io: CliIo): Promise<number> {
  try {
    const loaded = await resolveAgentIdentity();
    try {
      const network = resolveConfiguredNetwork();
      const relayerUrl =
        process.env.ROHAN_RELAYER_URL || 'https://api.rohanprotocol.network/api/v1/handshake';

      io.stdout(`🛡️  Rohan Sovereign Agent Identity ready (${loaded.source})`);
      io.stdout(`   • Agent DID:  ${loaded.did}`);
      io.stdout(`   • Network:    midnight-${network}`);
      if (loaded.filePath) {
        io.stdout(`   • Keystore:   ${loaded.filePath} (permissions: 0600, private key kept offline)`);
      } else {
        io.stdout('   • Source:     ROHAN_AGENT_PRIVATE_KEY environment variable');
      }

      const mcpEntry: Record<string, unknown> = {
        command: 'npx',
        args: ['-y', '--package', `@rohan-protocol/mcp@${ROHAN_MCP_VERSION}`, 'rohan-shield'],
      };

      if (network !== 'preprod' || relayerUrl !== 'https://api.rohanprotocol.network/api/v1/handshake') {
        mcpEntry.env = {
          ...(network !== 'preprod' ? { ROHAN_NETWORK: network } : {}),
          ...(relayerUrl !== 'https://api.rohanprotocol.network/api/v1/handshake'
            ? { ROHAN_RELAYER_URL: relayerUrl }
            : {}),
        };
      }

      const configSnippet = {
        mcpServers: {
          'rohan-shield': mcpEntry,
        },
      };

      io.stdout('');
      io.stdout('📋 Claude Desktop / Cursor MCP Config (copy & paste):');
      io.stdout(JSON.stringify(configSnippet, null, 2));
      if (loaded.source === 'env') {
        io.stdout('');
        io.stdout('ℹ️  Note: ROHAN_AGENT_PRIVATE_KEY is active in this shell; ensure it is set in your MCP host env if you want to override ~/.rohan/agent-identity.json.');
      }
      return 0;
    } finally {
      if (typeof (loaded.signer as any).destroy === 'function') {
        (loaded.signer as any).destroy();
      }
    }
  } catch (err: any) {
    io.stderr(`❌ Initialization failed: ${err?.message || err}`);
    return 1;
  }
}

async function handleStatus(io: CliIo): Promise<number> {
  let network: NetworkId;
  try {
    network = resolveConfiguredNetwork();
  } catch (err: any) {
    io.stderr(`❌ Configuration error: ${err?.message || err}`);
    return 1;
  }

  const relayerUrl =
    process.env.ROHAN_RELAYER_URL || 'https://api.rohanprotocol.network/api/v1/handshake';
  const contractAddress =
    process.env.ROHAN_CONTRACT_ADDRESS ||
    '585ac0c4448257507d8ffa2a89e2aa00abd86ec9e94bdb6f553bc83e05f4dd0e';

  let agentDid: string | null = null;
  let identityStatus = 'not-initialized';
  let keystorePath: string | null = null;

  const envHex = process.env.ROHAN_AGENT_PRIVATE_KEY?.trim();
  if (envHex) {
    try {
      const loaded = await resolveAgentIdentity({ privateKeyHex: envHex });
      agentDid = loaded.did;
      identityStatus = 'env (ROHAN_AGENT_PRIVATE_KEY)';
      if (typeof (loaded.signer as any).destroy === 'function') {
        (loaded.signer as any).destroy();
      }
    } catch (err: any) {
      io.stderr(`❌ Invalid ROHAN_AGENT_PRIVATE_KEY: ${err?.message || err}`);
      return 1;
    }
  } else {
    const targetPath = defaultKeystorePath();
    keystorePath = targetPath;
    let exists = false;
    try {
      fs.lstatSync(targetPath);
      exists = true;
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        io.stderr(`❌ Could not inspect keystore "${targetPath}": ${err?.message || err}`);
        return 1;
      }
    }

    if (exists) {
      try {
        const signer = await loadKeystoreFile(targetPath);
        agentDid = signer.did;
        identityStatus = 'filesystem (verified)';
        signer.destroy();
      } catch (err: any) {
        const msg = err instanceof KeystoreResolutionError ? err.message : String(err?.message || err);
        io.stderr(`❌ Keystore verification failed: ${msg}`);
        return 1;
      }
    }
  }

  const client = new RohanClient({
    network,
    contractAddress,
    relayerUrl,
    apiKey: process.env.ROHAN_API_KEY || '',
  });

  let relayerHealthy = false;
  let blockHeight: number | null = null;
  let stateRoot: string | null = null;
  let relayerError: string | null = null;

  try {
    const state = await withTimeout(
      client.getLedgerState(),
      8500,
      'Timed out after 8500ms'
    );
    relayerHealthy = true;
    blockHeight = state.blockHeight ?? null;
    stateRoot = state.currentStateRoot ?? null;
  } catch (err: any) {
    relayerError = err?.message || 'Unreachable';
  }

  io.stdout(`🛡️  Rohan Protocol Status (v${ROHAN_MCP_VERSION})`);
  io.stdout(`   • Identity:      ${agentDid ?? 'Not initialized (run "rohan-shield init" to provision)'}`);
  io.stdout(`   • Source:        ${identityStatus}`);
  if (keystorePath) {
    io.stdout(`   • Keystore Path: ${keystorePath}`);
  }
  io.stdout(`   • Network:       midnight-${network}`);
  io.stdout(`   • Contract:      ${contractAddress}`);
  io.stdout(`   • Relayer:       ${relayerHealthy ? 'ONLINE' : `OFFLINE (${relayerError})`}`);
  if (relayerHealthy) {
    io.stdout(`   • Block Height:  ${blockHeight ?? 'n/a'}`);
    io.stdout(`   • State Root:    ${stateRoot ?? 'n/a'}`);
  }

  return 0;
}

async function handleProve(args: string[], io: CliIo): Promise<number> {
  let dryRun = false;
  let warm = false;
  let jsonOut = false;
  let includeSalt = false;
  let minStr = '10000';
  let maxStr = '100000';
  let amountStr: string | undefined;
  let secretEnv: string | undefined;
  let intentLabel = 'cli-dry-run-policy-check';
  let cacheDir: string | undefined;

  try {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--dry-run') {
        dryRun = true;
      } else if (arg === '--warm') {
        warm = true;
      } else if (arg === '--json') {
        jsonOut = true;
      } else if (arg === '--include-salt') {
        includeSalt = true;
      } else if (arg === '--min' && i + 1 < args.length) {
        minStr = args[++i];
      } else if (arg === '--max' && i + 1 < args.length) {
        maxStr = args[++i];
      } else if (arg === '--amount' && i + 1 < args.length) {
        amountStr = args[++i];
      } else if (arg === '--secret-env' && i + 1 < args.length) {
        secretEnv = args[++i];
      } else if (arg === '--intent' && i + 1 < args.length) {
        intentLabel = args[++i];
      } else if (arg === '--cache-dir' && i + 1 < args.length) {
        cacheDir = args[++i];
      } else {
        throw new Error(`UNKNOWN_FLAG: Unrecognized option "${arg}".`);
      }
    }

    if (!dryRun) {
      throw new Error('MISSING_DRY_RUN: CLI prove currently requires --dry-run (for live L1 settlement use the MCP tool rohan_prove_policy_handshake).');
    }
    if (amountStr !== undefined && secretEnv !== undefined) {
      throw new Error('INVALID_ARGUMENTS: Provide either --amount or --secret-env, not both.');
    }

    const publicMin = parseUint64Arg(minStr, '--min');
    const publicMax = parseUint64Arg(maxStr, '--max');
    if (publicMin > publicMax) {
      throw new Error('INVALID_POLICY_RANGE: --min must be <= --max.');
    }

    const secretAmount = secretEnv !== undefined
      ? readSecretEnvUint64(secretEnv)
      : parseUint64Arg(amountStr ?? '42500', '--amount');

    if (secretAmount < publicMin || secretAmount > publicMax) {
      io.stderr(`❌ POLICY_VIOLATION: Secret value is outside [${publicMin}, ${publicMax}].`);
      return 3;
    }

    const network = resolveConfiguredNetwork();
    const { RohanWasmProverPool } = await import('./proving/prover-pool.js');
    const { resolveDefaultZkCacheDir } = await import('./proving/key-material-cache.js');
    const effectiveCacheDir = cacheDir ?? resolveDefaultZkCacheDir();

    const pool = new RohanWasmProverPool({
      mode: warm ? 'warm' : 'ephemeral',
      cacheDir: effectiveCacheDir,
    });

    try {
      const intentHash1 = crypto
        .createHash('sha256')
        .update(`cli:${intentLabel}:${publicMin}:${publicMax}:${Date.now()}:1`)
        .digest('hex');

      const coldRes = await pool.provePolicyHandshake({
        network,
        contractAddress: POLICY_V2_DEFAULT_CONTRACT_ADDRESS,
        secretAmount: secretAmount.toString(),
        publicMin: publicMin.toString(),
        publicMax: publicMax.toString(),
        intentHashHex: intentHash1,
        dryRun: true,
        includeDisclosureSalt: includeSalt,
      });

      let warmRes: typeof coldRes | undefined;
      if (warm) {
        const intentHash2 = crypto
          .createHash('sha256')
          .update(`cli:${intentLabel}:${publicMin}:${publicMax}:${Date.now()}:2`)
          .digest('hex');
        warmRes = await pool.provePolicyHandshake({
          network,
          contractAddress: POLICY_V2_DEFAULT_CONTRACT_ADDRESS,
          secretAmount: secretAmount.toString(),
          publicMin: publicMin.toString(),
          publicMax: publicMax.toString(),
          intentHashHex: intentHash2,
          dryRun: true,
          includeDisclosureSalt: includeSalt,
        });
      }

      if (jsonOut) {
        io.stdout(
          JSON.stringify(
            {
              status: 'dry_run_only',
              settledOnChain: false,
              circuit: 'rohan_policy_v2',
              k: 9,
              contractAddress: POLICY_V2_DEFAULT_CONTRACT_ADDRESS,
              policyRange: { publicMin: publicMin.toString(), publicMax: publicMax.toString() },
              coldRun: {
                durationMs: coldRes.durationMs,
                finalizedTxBytes: coldRes.finalizedTxBytes.byteLength,
                intentHash: intentHash1,
                publicCommitment: coldRes.publicCommitment,
                publicCommitmentHex: coldRes.publicCommitmentHex,
                ...(coldRes.disclosureSaltHex ? { disclosureSaltHex: coldRes.disclosureSaltHex } : {}),
              },
              ...(warmRes
                ? {
                    warmRun: {
                      durationMs: warmRes.durationMs,
                      finalizedTxBytes: warmRes.finalizedTxBytes.byteLength,
                      publicCommitment: warmRes.publicCommitment,
                      publicCommitmentHex: warmRes.publicCommitmentHex,
                    },
                  }
                : {}),
            },
            null,
            2,
          ),
        );
      } else {
        io.stdout(`Rohan Shield v${ROHAN_MCP_VERSION} — Local ZKIR v3 Policy Prover (dry-run, no Docker)`);
        io.stdout(`  Circuit:      rohan_policy_v2 (k=9, prove_policy_handshake)`);
        io.stdout(`  Policy:       ${publicMin.toString()} <= [SECRET] <= ${publicMax.toString()}`);
        io.stdout(`  SRS Cache:    ${effectiveCacheDir}`);
        io.stdout(
          `  Run 1 (cold): ${(coldRes.durationMs / 1000).toFixed(2)} s | FinalizedTransaction: ${(coldRes.finalizedTxBytes.byteLength / 1024).toFixed(2)} KB | local bind: OK`,
        );
        if (warmRes) {
          io.stdout(
            `  Run 2 (warm): ${(warmRes.durationMs / 1000).toFixed(2)} s | FinalizedTransaction: ${(warmRes.finalizedTxBytes.byteLength / 1024).toFixed(2)} KB | local bind: OK`,
          );
        }
        io.stdout(`  Commitment:   0x${coldRes.publicCommitmentHex}`);
        if (coldRes.disclosureSaltHex) {
          io.stdout(`  Salt (opt-in): ${coldRes.disclosureSaltHex}`);
        }
        io.stdout('  Network:      0 bytes submitted (dry-run mode)');
      }
      return 0;
    } finally {
      await pool.shutdown();
    }
  } catch (err: any) {
    const msg = err?.message || String(err);
    io.stderr(`❌ ${msg}`);
    if (/INVALID_ARGUMENTS|INVALID_POLICY_RANGE|INVALID_SECRET_ENV_PREFIX|MISSING_SECRET_ENV|MISSING_DRY_RUN|UNKNOWN_FLAG/i.test(msg)) {
      return 2;
    }
    return 1;
  }
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function fetchPolicyV2RawStateHex(opts: { relayerUrl?: string; indexerUrl?: string }): Promise<string> {
  if (opts.indexerUrl) {
    const query = `query { contractAction(address: "${POLICY_V2_DEFAULT_CONTRACT_ADDRESS}") { state } }`;
    const res = await fetch(opts.indexerUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Indexer query failed with HTTP ${res.status}`);
    const json: any = await res.json();
    if (json.errors?.length) throw new Error(json.errors[0].message);
    const hex = json?.data?.contractAction?.state;
    if (!hex) throw new Error('Indexer returned no state for policy-v2 contract.');
    return hex;
  }

  const origin = (opts.relayerUrl || process.env.ROHAN_RELAYER_URL || 'https://api.rohanprotocol.network')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api\/v1\/handshake(?:\/stream)?$/, '');
  const res = await fetch(`${origin}/api/v1/contracts/policy-v2/state`, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(process.env.ROHAN_API_KEY ? { 'x-rohan-api-key': process.env.ROHAN_API_KEY } : {}),
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Relayer state fetch failed with HTTP ${res.status}`);
  const json: any = await res.json();
  if (!json.rawStateHex) throw new Error('Relayer returned no rawStateHex.');
  return json.rawStateHex;
}

async function handleVerifyV2Bundle(args: string[], io: CliIo): Promise<number> {
  const bundlePath = args[0];
  let online = false;
  let offline = false;
  let jsonOut = false;
  let relayerUrl: string | undefined;
  let indexerUrl: string | undefined;
  let amountStr: string | undefined;
  let secretEnv: string | undefined;
  let saltHexOverride: string | undefined;

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--online') {
      online = true;
    } else if (arg === '--offline') {
      offline = true;
    } else if (arg === '--json') {
      jsonOut = true;
    } else if (arg === '--relayer-url' && i + 1 < args.length) {
      relayerUrl = args[++i];
      online = true;
    } else if (arg === '--indexer-url' && i + 1 < args.length) {
      indexerUrl = args[++i];
      online = true;
    } else if (arg === '--amount' && i + 1 < args.length) {
      amountStr = args[++i];
    } else if (arg === '--secret-env' && i + 1 < args.length) {
      secretEnv = args[++i];
    } else if (arg === '--salt-hex' && i + 1 < args.length) {
      saltHexOverride = args[++i];
    } else {
      io.stderr(`❌ UNKNOWN_FLAG: Unrecognized option "${arg}".`);
      return 2;
    }
  }

  if (offline) online = false;
  if (amountStr !== undefined && secretEnv !== undefined) {
    io.stderr('❌ INVALID_ARGUMENTS: Provide either --amount or --secret-env, not both.');
    return 2;
  }

  if (!fs.existsSync(bundlePath)) {
    io.stderr(`❌ FILE_NOT_FOUND: Audit bundle file "${bundlePath}" does not exist.`);
    return 2;
  }

  let bundleObj: RohanAuditBundle;
  try {
    bundleObj = JSON.parse(fs.readFileSync(bundlePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err: any) {
    io.stderr(`❌ INVALID_JSON: Bundle file "${bundlePath}" is not valid JSON: ${err?.message || err}`);
    return 2;
  }

  const baseResult = await verifyAuditBundle(bundleObj);
  const checks: Array<{ name: string; status: 'pass' | 'fail' | 'skipped'; detail: string }> = [
    {
      name: 'offline_bundle',
      status: baseResult.valid ? 'pass' : 'fail',
      detail: baseResult.valid
        ? `schemaValid=${baseResult.schemaValid}, intentBindingValid=${baseResult.intentBindingValid}, signatureValid=${baseResult.signatureValid}`
        : baseResult.errors.join(' | '),
    },
  ];

  let exitCode = baseResult.valid ? 0 : 3;

  // Optional L1 Anchor check against settled_intents Map
  if (online && bundleObj.circuitName === 'prove_policy_handshake') {
    if (bundleObj.contractAddress?.replace(/^0x/i, '').toLowerCase() !== POLICY_V2_DEFAULT_CONTRACT_ADDRESS) {
      checks.push({
        name: 'l1_anchor',
        status: 'fail',
        detail: `Unexpected contractAddress ${bundleObj.contractAddress}`,
      });
      exitCode = 3;
    } else {
      try {
        const rawStateHex = await fetchPolicyV2RawStateHex({ relayerUrl, indexerUrl });
        const compactRuntime = await import('@midnight-ntwrk/compact-runtime');
        const ledgerUrl = new URL('./proving/policy-v2/contract/index.js', import.meta.url).href;
        const { ledger: parsePolicyV2Ledger } = await import(ledgerUrl);

        const cs = compactRuntime.ContractState.deserialize(
          new Uint8Array(Buffer.from(rawStateHex.replace(/^0x/i, ''), 'hex')),
        );
        const parsed = parsePolicyV2Ledger(cs.data);
        const intentKey = new Uint8Array(Buffer.from(bundleObj.intentHash, 'hex'));

        if (!parsed.settled_intents.member(intentKey)) {
          checks.push({
            name: 'l1_anchor',
            status: 'fail',
            detail: `intentHash ${bundleObj.intentHash} not found in on-chain settled_intents Map`,
          });
          exitCode = 3;
        } else if (bundleObj.policyProof) {
          const chainCommit: bigint = parsed.settled_intents.lookup(intentKey);
          const expectedCommit = BigInt(bundleObj.policyProof.publicCommitment);
          if (chainCommit !== expectedCommit) {
            checks.push({
              name: 'l1_anchor',
              status: 'fail',
              detail: 'On-chain settled_intents commitment mismatch.',
            });
            exitCode = 3;
          } else {
            checks.push({
              name: 'l1_anchor',
              status: 'pass',
              detail: `Confirmed intentHash & publicCommitment in on-chain settled_intents (txHash=${bundleObj.txHash}; calldata [publicMin, publicMax] not fetched)`,
            });
          }
        } else {
          checks.push({
            name: 'l1_anchor',
            status: 'pass',
            detail: `Confirmed intentHash in on-chain settled_intents (txHash=${bundleObj.txHash}; calldata [publicMin, publicMax] not fetched)`,
          });
        }
      } catch (netErr: any) {
        checks.push({
          name: 'l1_anchor',
          status: 'fail',
          detail: netErr?.message || String(netErr),
        });
        if (exitCode === 0) exitCode = 1;
      }
    }
  } else {
    checks.push({
      name: 'l1_anchor',
      status: 'skipped',
      detail: online ? 'Skipped (non-V2 bundle)' : 'Skipped (pass --online to verify on Midnight L1)',
    });
  }

  // Optional Selective Disclosure check
  if (amountStr !== undefined || secretEnv !== undefined) {
    if (!bundleObj.policyProof) {
      checks.push({
        name: 'selective_disclosure',
        status: 'fail',
        detail: 'Bundle does not contain policyProof metadata.',
      });
      if (exitCode === 0) exitCode = 2;
    } else {
      let amount: bigint;
      try {
        amount = secretEnv !== undefined
          ? readSecretEnvUint64(secretEnv)
          : parseUint64Arg(amountStr!, '--amount');
      } catch (argErr: any) {
        io.stderr(`❌ ${argErr?.message || argErr}`);
        return 2;
      }

      const saltHex = (saltHexOverride || bundleObj.policyProof.disclosureSaltHex || '')
        .replace(/^0x/i, '')
        .toLowerCase();
      if (!/^[0-9a-f]{62,64}$/.test(saltHex)) {
        checks.push({
          name: 'selective_disclosure',
          status: 'fail',
          detail: 'Missing or invalid disclosure salt: pass --salt-hex <hex> or use a bundle created with includeDisclosureSalt: true.',
        });
        if (exitCode === 0) exitCode = 2;
      } else {
        const min = BigInt(bundleObj.policyProof.publicMin);
        const max = BigInt(bundleObj.policyProof.publicMax);
        const compactRuntime = await import('@midnight-ntwrk/compact-runtime');
        const uint64Type = new compactRuntime.CompactTypeUnsignedInteger(UINT64_MAX, 8);
        const computedCommit = compactRuntime.transientCommit(
          uint64Type,
          amount,
          BigInt(`0x${saltHex}`),
        );
        const expectedCommit = BigInt(bundleObj.policyProof.publicCommitment);

        if (amount < min || amount > max) {
          checks.push({
            name: 'selective_disclosure',
            status: 'fail',
            detail: `Disclosed amount is outside policy bounds [${min}, ${max}].`,
          });
          exitCode = 3;
        } else if (computedCommit !== expectedCommit) {
          checks.push({
            name: 'selective_disclosure',
            status: 'fail',
            detail: 'transientCommit(amount, disclosureSaltHex) does not match bundle.policyProof.publicCommitment.',
          });
          exitCode = 3;
        } else {
          checks.push({
            name: 'selective_disclosure',
            status: 'pass',
            detail: `Opening valid: transientCommit matches publicCommitment within [${min}, ${max}].`,
          });
        }
      }
    }
  } else {
    checks.push({
      name: 'selective_disclosure',
      status: 'skipped',
      detail: 'Zero-knowledge mode (no --amount provided)',
    });
  }

  const valid = exitCode === 0;
  if (jsonOut) {
    io.stdout(
      JSON.stringify(
        {
          valid,
          exitCode,
          circuitName: bundleObj.circuitName ?? 'verify_batched_handshakes',
          contractAddress: bundleObj.contractAddress,
          intentHash: bundleObj.intentHash,
          checks,
        },
        null,
        2,
      ),
    );
  } else {
    io.stdout(valid ? '✅ AUDIT RESULT: VALID' : '❌ AUDIT RESULT: INVALID');
    if (bundleObj.circuitName) io.stdout(`   • Circuit:     ${bundleObj.circuitName}`);
    if (bundleObj.agentDid) io.stdout(`   • Agent DID:   ${bundleObj.agentDid}`);
    if (bundleObj.txHash) io.stdout(`   • L1 TxHash:   ${bundleObj.txHash}`);
    for (const c of checks) {
      io.stdout(`   • [${c.status.toUpperCase()}] ${c.name}: ${c.detail}`);
    }
  }

  return exitCode;
}

async function handleVerify(args: string[], io: CliIo): Promise<number> {
  if (args.length === 0) {
    io.stderr('❌ Usage: rohan-shield verify [<payload.json>] <audit-bundle.json|sha256-digest>');
    return 1;
  }

  // 1-Arg oder V2 Bundle-Verify mit Flags (zweites Arg ist ein Flag wie --online / --json / --offline / --amount)
  if (args.length === 1 || args[1].startsWith('--')) {
    return handleVerifyV2Bundle(args, io);
  }

  const [payloadPath, target] = args;

  let payloadRaw: string;
  try {
    payloadRaw = fs.readFileSync(payloadPath, 'utf8');
  } catch (err: any) {
    io.stderr(`❌ FILE_NOT_FOUND: Could not read payload file "${payloadPath}": ${err?.message || err}`);
    return 1;
  }

  let payloadObj: unknown;
  try {
    payloadObj = JSON.parse(payloadRaw.replace(/^\uFEFF/, ''));
  } catch (err: any) {
    io.stderr(`❌ INVALID_JSON: Payload file "${payloadPath}" is not valid JSON: ${err?.message || err}`);
    return 1;
  }

  if (!payloadObj || typeof payloadObj !== 'object' || Array.isArray(payloadObj)) {
    io.stderr('❌ INVALID_PAYLOAD: Plaintext payload file must contain a JSON object.');
    return 1;
  }
  const payload = payloadObj as Record<string, unknown>;

  const looksLikePath =
    target.endsWith('.json') || target.includes('/') || target.includes('\\') || fs.existsSync(target);

  if (looksLikePath) {
    if (!fs.existsSync(target)) {
      io.stderr(`❌ FILE_NOT_FOUND: Audit bundle file "${target}" does not exist.`);
      return 1;
    }

    let bundleObj: RohanAuditBundle;
    try {
      bundleObj = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err: any) {
      io.stderr(`❌ INVALID_JSON: Bundle file "${target}" is not valid JSON: ${err?.message || err}`);
      return 1;
    }

    const result = await verifyAuditBundle(bundleObj, payload);

    io.stdout(result.valid ? '✅ AUDIT RESULT: VALID (Offline Cryptographic Verification Passed)' : '❌ AUDIT RESULT: INVALID / TAMPERED');
    io.stdout(`   • Schema Valid:         ${result.schemaValid}`);
    io.stdout(`   • Payload Match:        ${result.payloadMatch}`);
    io.stdout(`   • Intent Binding Valid: ${result.intentBindingValid}`);
    io.stdout(`   • Ed25519 Signature:    ${result.signatureValid === null ? 'unsigned (no identityProof)' : result.signatureValid}`);
    if (bundleObj?.agentDid) io.stdout(`   • Agent DID:            ${bundleObj.agentDid}`);
    if (bundleObj?.txHash) io.stdout(`   • L1 TxHash:            ${bundleObj.txHash}`);
    if (result.errors.length > 0) {
      io.stderr(`   • Errors:               ${result.errors.join(' | ')}`);
    }

    return result.valid ? 0 : 1;
  }

  const cleanExpected = target.replace(/^(?:sha256:|0x)/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanExpected)) {
    io.stderr('❌ INVALID_DIGEST: Expected a valid audit-bundle.json path or 64-character SHA-256 hex digest.');
    return 1;
  }

  try {
    const computed = await computePayloadDigest(payload);
    const computedHex = computed.slice('sha256:'.length);
    const match = constantTimeHexEqual(computedHex, cleanExpected);

    io.stdout(match ? '✅ DIGEST MATCH: VALID (RFC 8785 JCS + SHA-256)' : '❌ DIGEST MISMATCH: INVALID / TAMPERED');
    io.stdout(`   • Expected: ${cleanExpected}`);
    io.stdout(`   • Computed: ${computedHex}`);
    return match ? 0 : 1;
  } catch (err: any) {
    io.stderr(`❌ VERIFICATION_ERROR: ${err?.message || err}`);
    return 1;
  }
}

export async function runCli(argv: string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const [command, ...rest] = argv;

  if (command === '--help' || command === '-h' || command === 'help') {
    printUsage(io, 'stdout');
    return 0;
  }

  if (command === '--version' || command === '-v') {
    io.stdout(ROHAN_MCP_VERSION);
    return 0;
  }

  if (command === 'init') {
    return handleInit(io);
  }

  if (command === 'status') {
    return handleStatus(io);
  }

  if (command === 'prove') {
    return handleProve(rest, io);
  }

  if (command === 'verify') {
    return handleVerify(rest, io);
  }

  io.stderr(`❌ UNKNOWN_COMMAND: "${command}" is not a recognized subcommand.`);
  io.stderr('');
  printUsage(io, 'stderr');
  return 1;
}
