import type { AgentSigner } from './identity/did.js';
import type { RequestIdentityV1 } from './identity/envelope.js';
import type { RohanAuditBundle } from './identity/bundle.js';

export interface RohanConfig {
  network?: 'preprod' | 'testnet' | 'mainnet';
  contractAddress?: string;
  relayerUrl?: string;
  apiKey?: string;
  signer?: AgentSigner;
}

export interface AgentHandshakeIntent {
  agentId?: string;
  intent: string;
  counterpartyId?: string;
  timestamp?: number;
  privateData?: Record<string, unknown>;
  confidentialPayload?: Record<string, unknown>;
}

export interface HandshakeCommitmentPayload {
  proofBlob?: string;
  publicInputs: {
    intentHash: string;
    agentId: string;
    timestamp: number;
  };
  circuitName: string;
  contractAddress: string;
  identity?: RequestIdentityV1;
}

export interface PolicyV2ProofMetadata {
  contractAddress: string;
  circuitName: 'prove_policy_handshake';
  publicMin: string;
  publicMax: string;
  publicCommitment: string;
  publicCommitmentHex: string;
  commRandHex?: string;
  disclosureSaltHex?: string;
}

export interface PolicyV2StateResponse {
  success: boolean;
  contractAddress: string;
  rawStateHex: string;
  ledgerParametersHex: string;
  blockHeight: number | null;
  lastTxHash: string | null;
  network: string;
  fetchedAt: number;
  cacheTtlMs: number;
  cacheAgeMs?: number;
}

export interface PolicyV2SettleRequest {
  contractAddress: string;
  circuitName: 'prove_policy_handshake';
  publicInputs: {
    agentId: string;
    intentHash: string;
    timestamp: number;
    publicCommitment?: string;
  };
  identity: RequestIdentityV1;
  finalizedTxBase64: string;
}

export interface HandshakeReceipt {
  success: boolean;
  status: 'confirmed' | 'pending' | 'failed';
  mode?: string;
  contractAddress: string;
  circuitName?: string;
  intentHash: string;
  publicCommitment?: string;
  txHash: string;
  blockHeight?: number | null;
  gasPaidBy?: string;
  engine?: string;
  timestamp: number;
  payloadDigest?: string;
  auditBundle?: RohanAuditBundle;
}

export interface TransactionRecord {
  txHash: string;
  stateRoot: string;
  intentHash: string;
  blockHeight: number | null;
  status: string;
  timestamp: number;
}

export interface TransactionHistoryResponse {
  success: boolean;
  contractAddress: string;
  network: string;
  count: number;
  transactions: TransactionRecord[];
}
