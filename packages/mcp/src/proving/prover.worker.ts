import { randomBytes } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import * as compactRuntime from '@midnight-ntwrk/compact-runtime';
import * as ledger from '@midnightntwrk/ledger-v9';
import { provingProvider } from '@midnightntwrk/zkir-v3';
import { CachedKeyMaterialProvider } from './key-material-cache.js';
import type { ProveWorkerRequest, ProveWorkerResponse } from './types.js';

if (!parentPort) {
  throw new Error('prover.worker.ts must run inside a Node.js worker_threads Worker.');
}

const UINT64_TYPE = new compactRuntime.CompactTypeUnsignedInteger(18446744073709551615n, 8);
let cachedProvider: CachedKeyMaterialProvider | null = null;
let cachedContractCtor: any = null;

async function getContractCtor(assetsDir: string) {
  if (!cachedContractCtor) {
    const modUrl = pathToFileURL(path.join(assetsDir, 'contract', 'index.js')).href;
    const mod = await import(modUrl);
    cachedContractCtor = mod.Contract;
  }
  return cachedContractCtor;
}

parentPort.on('message', async (msg: ProveWorkerRequest) => {
  const start = performance.now();
  const { jobId, input, assetsDir, cacheDir } = msg;

  let secretAmount = 0n;
  let secretSalt = 0n;

  try {
    if (!cachedProvider) {
      cachedProvider = new CachedKeyMaterialProvider(assetsDir, cacheDir);
    }

    secretAmount = BigInt(input.secretAmount);
    const publicMin = BigInt(input.publicMin);
    const publicMax = BigInt(input.publicMax);

    if (secretAmount < 0n || secretAmount > 18446744073709551615n) {
      throw new Error('INVALID_SECRET_AMOUNT: Value must fit in uint64.');
    }
    if (publicMin > publicMax) {
      throw new Error('INVALID_POLICY_RANGE: publicMin must be <= publicMax.');
    }
    if (!/^[0-9a-f]{64}$/i.test(input.intentHashHex)) {
      throw new Error('INVALID_INTENT_HASH: Expected 64-char hex intentHash.');
    }

    const contractAddress = input.contractAddress.replace(/^0x/i, '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(contractAddress)) {
      throw new Error('INVALID_CONTRACT_ADDRESS: Expected 64-char hex contractAddress.');
    }

    // Fresh 31-byte CSPRNG salt per handshake prevents cross-handshake linkability on chain
    const saltBuf = randomBytes(31);
    const disclosureSaltHex = input.includeDisclosureSalt ? saltBuf.toString('hex') : undefined;
    secretSalt = BigInt(`0x${saltBuf.toString('hex')}`);
    saltBuf.fill(0);

    const publicCommitment = compactRuntime.transientCommit(UINT64_TYPE, secretAmount, secretSalt);
    const commitmentBytes = compactRuntime.bigIntToValue(publicCommitment)[0];
    const publicCommitmentHex = Buffer.from(commitmentBytes).toString('hex').toLowerCase().padEnd(64, '0');
    if (!/^[0-9a-f]{64}$/.test(publicCommitmentHex)) throw new Error('INVALID_COMMITMENT_ENCODING');
    const intentHashBytes = new Uint8Array(Buffer.from(input.intentHashHex, 'hex'));

    const ContractCtor = await getContractCtor(assetsDir);
    const contract = new ContractCtor({
      secret_amount: (ctx: any) => [ctx.privateState, ctx.privateState.amount],
      secret_salt: (ctx: any) => [ctx.privateState, ctx.privateState.salt],
    });

    const coinPk = '0'.repeat(64);
    const dummyInit = await contract.initialState(
      compactRuntime.createConstructorContext({ amount: secretAmount, salt: secretSalt }, coinPk),
    );

    let compactState = dummyInit.currentContractState;
    let rawStateBytes: Uint8Array;
    if (input.rawStateHex) {
      rawStateBytes = new Uint8Array(Buffer.from(input.rawStateHex, 'hex'));
      compactState = compactRuntime.ContractState.deserialize(rawStateBytes);
    } else {
      // Dry-run fallback using virgin contract state
      const keyMat = await cachedProvider.lookupKey('prove_policy_handshake');
      if (!keyMat) throw new Error('Missing local prove_policy_handshake key material.');
      const dummyLedgerState = ledger.ContractState.deserialize(compactState.serialize());
      const op = new ledger.ContractOperation();
      op.verifierKey = keyMat.verifierKey;
      dummyLedgerState.setOperation('prove_policy_handshake', op);
      rawStateBytes = dummyLedgerState.serialize();
      compactState = compactRuntime.ContractState.deserialize(rawStateBytes);
    }

    const ctx = compactRuntime.createCircuitContext({
      circuitId: 'prove_policy_handshake',
      contractAddress,
      coinPublicKeyOrZswapState: dummyInit.currentZswapLocalState,
      contractState: compactState,
      privateState: { amount: secretAmount, salt: secretSalt },
    });

    const callRes = await contract.provableCircuits.prove_policy_handshake(
      ctx,
      publicMin,
      publicMax,
      publicCommitment,
      intentHashBytes,
    );
    const trace = callRes.context.callProofDataTrace[0];

    const ledgerState = ledger.ContractState.deserialize(rawStateBytes);
    const qCtx = new ledger.QueryContext(ledgerState.data, contractAddress);
    const liveParams = input.ledgerParametersHex
      ? ledger.LedgerParameters.deserialize(new Uint8Array(Buffer.from(input.ledgerParametersHex, 'hex')))
      : ledger.LedgerParameters.initialParameters();

    const commRand = ledger.communicationCommitmentRandomness();
    const preTx = new ledger.PreTranscript(qCtx, trace.publicTranscript, undefined);
    const [guaranteed, fallible] = ledger.partitionTranscripts([preTx], liveParams)[0];

    const keyMat = await cachedProvider.lookupKey('prove_policy_handshake');
    if (!keyMat) throw new Error('Missing prove_policy_handshake verifier key in local manifest.');

    let op = ledgerState.operation('prove_policy_handshake');
    if (!op || !op.verifierKey) {
      op = new ledger.ContractOperation();
      op.verifierKey = keyMat.verifierKey;
    } else if (Buffer.compare(Buffer.from(op.verifierKey), Buffer.from(keyMat.verifierKey)) !== 0) {
      throw new Error('VERIFIER_KEY_MISMATCH: Contract verifierKey does not match SHA-256 verified manifest.');
    }

    const callProto = new ledger.ContractCallPrototype(
      contractAddress,
      'prove_policy_handshake',
      op,
      guaranteed,
      fallible,
      trace.privateTranscriptOutputs,
      trace.input,
      trace.output,
      commRand,
      'prove_policy_handshake',
    );

    const ttlMs = input.ttlMs ?? 15 * 60_000;
    const unprovenTx = ledger.Transaction.fromPartsRandomized(
      input.network,
      undefined,
      undefined,
      ledger.Intent.new(new Date(Date.now() + ttlMs)).addCall(callProto),
    );

    const provider = provingProvider(cachedProvider);
    const provenTx = await unprovenTx.prove(
      provider,
      liveParams.transactionCostModel.runtimeCostModel,
    );
    const boundTx = provenTx.bind();
    const txBytes = boundTx.serialize();

    // Copy into standalone ArrayBuffer so transferList never detaches WASM linear memory
    const owned = new Uint8Array(txBytes.byteLength);
    owned.set(txBytes);

    const commRandHex =
      typeof commRand === 'string'
        ? commRand
        : Buffer.from(commRand as unknown as Uint8Array).toString('hex');

    const response: ProveWorkerResponse = {
      jobId,
      ok: true,
      finalizedTxBuffer: owned.buffer,
      txHash: boundTx.transactionHash(),
      publicCommitment: publicCommitment.toString(),
      publicCommitmentHex,
      commRandHex,
      ...(disclosureSaltHex ? { disclosureSaltHex } : {}),
      durationMs: Math.round(performance.now() - start),
    };

    parentPort!.postMessage(response, [owned.buffer]);
  } catch (err: any) {
    const response: ProveWorkerResponse = {
      jobId,
      ok: false,
      durationMs: Math.round(performance.now() - start),
      error: err?.message || String(err),
    };
    parentPort!.postMessage(response);
  } finally {
    secretAmount = 0n;
    secretSalt = 0n;
  }
});
