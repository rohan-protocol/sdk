import type { NetworkId } from '@rohan-protocol/sdk';

export type ProvingMode = 'ephemeral' | 'warm';

export interface PolicyProveInput {
  readonly network: NetworkId;
  readonly contractAddress: string;
  readonly secretAmount: string;
  readonly publicMin: string;
  readonly publicMax: string;
  readonly intentHashHex: string;
  readonly rawStateHex?: string;
  readonly ledgerParametersHex?: string;
  readonly ttlMs?: number;
  readonly dryRun?: boolean;
  readonly includeDisclosureSalt?: boolean;
}

export interface ProveWorkerRequest {
  readonly jobId: string;
  readonly input: PolicyProveInput;
  readonly assetsDir: string;
  readonly cacheDir: string;
}

export interface ProveWorkerResponse {
  readonly jobId: string;
  readonly ok: boolean;
  readonly finalizedTxBuffer?: ArrayBuffer;
  readonly txHash?: string;
  readonly publicCommitment?: string;
  readonly publicCommitmentHex?: string;
  readonly commRandHex?: string;
  readonly disclosureSaltHex?: string;
  readonly durationMs: number;
  readonly error?: string;
}

export interface PolicyProveResult {
  readonly finalizedTxBytes: Uint8Array;
  readonly finalizedTxBase64: string;
  readonly txHash: string;
  readonly publicCommitment: string;
  readonly publicCommitmentHex: string;
  readonly commRandHex: string;
  readonly disclosureSaltHex?: string;
  readonly durationMs: number;
}
