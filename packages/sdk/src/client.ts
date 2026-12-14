import crypto from 'node:crypto';
import { MemorySanitizer } from './security/zeroize.js';
import { canonicalizeJson } from './security/jcs.js';
import { generateNonce, signEnvelope, type SignedHandshakeV1 } from './identity/envelope.js';
import {
  buildAuditBundle,
  computePayloadDigest,
  extractSealedIntentParts,
  sealActionIntentAsync,
} from './identity/bundle.js';
import type {
  RohanConfig,
  AgentHandshakeIntent,
  HandshakeCommitmentPayload,
  HandshakeReceipt,
  TransactionHistoryResponse,
  PolicyV2StateResponse,
  PolicyV2SettleRequest,
} from './types.js';

export interface LedgerState {
  success: boolean;
  status: string;
  contractAddress: string;
  currentStateRoot: string;
  blockHeight: number | null;
  lastTxHash: string | null;
  network: string;
  isMinedOnChain: boolean;
  cacheAgeMs?: number;
  cacheTtlMs?: number;
  fetchedAt: number;
}

export interface VerificationResult {
  valid: boolean;
  match: boolean;
  expectedDigest: string;
  computedDigest: string;
  canonicalPayload: string;
  algorithm: 'SHA-256 (RFC 8785 JCS)';
  verifiedAt: number;
}

function normalizeRelayerUrl(url?: string): string {
  if (!url) return 'https://api.rohanprotocol.network/api/v1/handshake';
  let clean = url.trim();
  while (clean.endsWith('/')) {
    clean = clean.slice(0, -1);
  }
  if (clean.endsWith('/api/v1/handshake') || clean.endsWith('/api/v1/handshake/stream')) {
    return clean;
  }
  return `${clean}/api/v1/handshake`;
}

function resolveRelayerOrigin(relayerUrl: string): string {
  let base = relayerUrl.trim();
  while (base.endsWith('/')) {
    base = base.slice(0, -1);
  }
  return base.replace(/\/api\/v1\/handshake(?:\/stream)?$/, '');
}

function resolveLedgerStateUrl(relayerUrl: string): string {
  return `${resolveRelayerOrigin(relayerUrl)}/api/v1/ledger-state`;
}

function resolveTransactionHistoryUrl(relayerUrl: string, limit: number): string {
  return `${resolveRelayerOrigin(relayerUrl)}/api/v1/transactions?limit=${limit}`;
}

export class RohanClient {
  public readonly config: Required<Omit<RohanConfig, 'signer'>> & Pick<RohanConfig, 'signer'>;

  constructor(config: RohanConfig | string = {}) {
    if (typeof config === 'string') {
      this.config = {
        contractAddress: config,
        network: 'preprod',
        relayerUrl: 'https://api.rohanprotocol.network/api/v1/handshake',
        apiKey: '',
        signer: undefined,
      };
    } else {
      this.config = {
        contractAddress: config.contractAddress || '585ac0c4448257507d8ffa2a89e2aa00abd86ec9e94bdb6f553bc83e05f4dd0e',
        network: config.network || 'preprod',
        relayerUrl: normalizeRelayerUrl(config.relayerUrl),
        apiKey: config.apiKey || '',
        signer: config.signer,
      };
    }
  }

  private async prepareProofContext(payload: AgentHandshakeIntent): Promise<{
    commitment: HandshakeCommitmentPayload;
    actionSummary?: string;
    payloadDigest?: string;
  }> {
    if (payload.confidentialPayload !== undefined && payload.privateData !== undefined) {
      throw new Error('INVALID_PAYLOAD: Provide either confidentialPayload or legacy privateData, not both.');
    }

    const timestamp = payload.timestamp || Date.now();
    const encoder = new TextEncoder();
    const signer = this.config.signer;

    if (signer && payload.agentId && payload.agentId !== signer.did) {
      throw new Error('SIGNER_MISMATCH: agentId must match the configured signer DID.');
    }

    const effectiveAgentId = signer?.did ?? payload.agentId;
    if (!effectiveAgentId) {
      throw new Error('MISSING_AGENT_ID: agentId is required when no signer is configured.');
    }

    let effectiveIntent = payload.intent;
    let witnessPrivatePart: Record<string, unknown> = {};
    let actionSummary: string | undefined;
    let payloadDigest: string | undefined;

    if (payload.confidentialPayload !== undefined) {
      const preSealed = extractSealedIntentParts(payload.intent);
      if (preSealed.payloadDigest) {
        throw new Error('INVALID_PAYLOAD: intent is already sealed with a digest; do not pass confidentialPayload simultaneously.');
      }
      const sealed = await sealActionIntentAsync(payload.intent, payload.confidentialPayload);
      effectiveIntent = sealed.sealedIntent;
      actionSummary = payload.intent;
      payloadDigest = sealed.payloadDigest;
      witnessPrivatePart = {};
    } else if (payload.privateData !== undefined) {
      witnessPrivatePart = payload.privateData;
      if (Object.keys(payload.privateData).length > 0) {
        payloadDigest = await computePayloadDigest(payload.privateData);
      }
      actionSummary = undefined;
    } else {
      const parts = extractSealedIntentParts(payload.intent);
      actionSummary = parts.actionSummary;
      payloadDigest = parts.payloadDigest;
      witnessPrivatePart = {};
    }

    const rawWitness = encoder.encode(
      `${effectiveAgentId}:${effectiveIntent}:${JSON.stringify(witnessPrivatePart)}:${timestamp}`
    );

    const commitmentPayload = await MemorySanitizer.withSecureWitness(rawWitness, async (witness) => {
      let intentHashHex: string;
      if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
        const digest = await globalThis.crypto.subtle.digest('SHA-256', witness as unknown as BufferSource);
        intentHashHex = Array.from(new Uint8Array(digest))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
      } else {
        intentHashHex = crypto.createHash('sha256').update(witness).digest('hex');
      }

      return {
        publicInputs: {
          intentHash: intentHashHex,
          agentId: effectiveAgentId,
          timestamp,
        },
        circuitName: 'verify_batched_handshakes',
        contractAddress: this.config.contractAddress.replace(/^0x/i, '').toLowerCase(),
      };
    });

    if (!signer) {
      return { commitment: commitmentPayload, actionSummary, payloadDigest };
    }

    const envelope: SignedHandshakeV1 = {
      domain: 'rohan-handshake',
      version: 1,
      did: signer.did,
      network: this.config.network,
      contractAddress: commitmentPayload.contractAddress,
      circuitName: 'verify_batched_handshakes',
      timestamp,
      intentHash: commitmentPayload.publicInputs.intentHash,
      nonce: generateNonce(),
    };
    const identity = await signEnvelope(envelope, signer);
    return {
      commitment: { ...commitmentPayload, identity },
      actionSummary,
      payloadDigest,
    };
  }

  async generateHandshakeProof(payload: AgentHandshakeIntent): Promise<HandshakeCommitmentPayload> {
    const { commitment } = await this.prepareProofContext(payload);
    return commitment;
  }

  async submitHandshake(payload: AgentHandshakeIntent): Promise<HandshakeReceipt> {
    const { commitment, actionSummary, payloadDigest } = await this.prepareProofContext(payload);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.config.apiKey ? { 'x-rohan-api-key': this.config.apiKey } : {}),
    };

    const response = await fetch(this.config.relayerUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(commitment),
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      throw new Error(err.error || `Relayer submission failed with HTTP ${response.status}`);
    }

    const rawReceipt = (await response.json()) as HandshakeReceipt;
    const enrichedReceipt: HandshakeReceipt = {
      ...rawReceipt,
      ...(payloadDigest ? { payloadDigest } : {}),
    };

    enrichedReceipt.auditBundle = buildAuditBundle({
      commitment,
      receipt: enrichedReceipt,
      network: this.config.network,
      actionSummary,
      payloadDigest,
    });

    return enrichedReceipt;
  }

  async getLedgerState(): Promise<LedgerState> {
    const url = resolveLedgerStateUrl(this.config.relayerUrl);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.config.apiKey ? { 'x-rohan-api-key': this.config.apiKey } : {}),
    };

    const response = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      throw new Error(err.error || `Failed to fetch ledger state with HTTP ${response.status}`);
    }

    return await response.json();
  }

  async getTransactionHistory(limit = 10): Promise<TransactionHistoryResponse> {
    const boundedLimit = Math.min(Math.max(1, Math.trunc(Number(limit) || 10)), 50);
    const url = resolveTransactionHistoryUrl(this.config.relayerUrl, boundedLimit);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.config.apiKey ? { 'x-rohan-api-key': this.config.apiKey } : {}),
    };

    const response = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(8000),
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      throw new Error(err.error || `Failed to fetch transaction history with HTTP ${response.status}`);
    }

    return await response.json();
  }

  async getPolicyV2State(): Promise<PolicyV2StateResponse> {
    const url = `${resolveRelayerOrigin(this.config.relayerUrl)}/api/v1/contracts/policy-v2/state`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.config.apiKey ? { 'x-rohan-api-key': this.config.apiKey } : {}),
    };

    const response = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      throw new Error(err.error || `Failed to fetch policy-v2 state with HTTP ${response.status}`);
    }

    return await response.json();
  }

  async submitPolicyV2Transaction(payload: PolicyV2SettleRequest): Promise<HandshakeReceipt> {
    const url = `${resolveRelayerOrigin(this.config.relayerUrl)}/api/v1/handshake/zk-settle`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.config.apiKey ? { 'x-rohan-api-key': this.config.apiKey } : {}),
    };

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      const message = err.error || `Policy V2 settlement failed with HTTP ${response.status}`;
      const wrapped: any = new Error(message);
      wrapped.statusCode = response.status;
      throw wrapped;
    }

    return (await response.json()) as HandshakeReceipt;
  }

  async verifyCommitment(
    payload: Record<string, unknown>,
    expectedDigest: string
  ): Promise<VerificationResult> {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Invalid argument: payload must be a non-null object.');
    }
    const payloadString = JSON.stringify(payload);
    if (payloadString.length > 256 * 1024) {
      throw new Error('PAYLOAD_TOO_LARGE: Plaintext exceeds maximum allowed size of 256 KB.');
    }
    if (!expectedDigest || typeof expectedDigest !== 'string') {
      throw new Error('Invalid argument: expectedDigest must be a string.');
    }

    const cleanExpected = expectedDigest.replace(/^(?:sha256:|0x)/i, '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanExpected)) {
      throw new Error('Invalid expectedDigest: must be a 64-character hexadecimal SHA-256 hash.');
    }

    const canonicalPayload = canonicalizeJson(payload);
    let computedDigest: string;

    if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.subtle) {
      const encoder = new TextEncoder();
      const digestBuffer = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(canonicalPayload));
      computedDigest = Array.from(new Uint8Array(digestBuffer))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
    } else {
      computedDigest = crypto.createHash('sha256').update(canonicalPayload, 'utf8').digest('hex').toLowerCase();
    }

    const match = crypto.timingSafeEqual(
      Buffer.from(computedDigest, 'hex'),
      Buffer.from(cleanExpected, 'hex')
    );

    return {
      valid: match,
      match,
      expectedDigest: cleanExpected,
      computedDigest,
      canonicalPayload,
      algorithm: 'SHA-256 (RFC 8785 JCS)',
      verifiedAt: Date.now(),
    };
  }
}

export class RohanRelayerClient extends RohanClient {
  async submitProof(proofData: HandshakeCommitmentPayload): Promise<HandshakeReceipt> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.config.apiKey ? { 'x-rohan-api-key': this.config.apiKey } : {}),
    };

    const response = await fetch(this.config.relayerUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(proofData),
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      throw new Error(err.error || `Relayer submission failed with HTTP ${response.status}`);
    }

    return await response.json();
  }

  async submitProofStream(proofData: HandshakeCommitmentPayload, onProgress?: (event: any) => void): Promise<HandshakeReceipt> {
    const streamUrl = this.config.relayerUrl.endsWith('/stream')
      ? this.config.relayerUrl
      : `${this.config.relayerUrl.replace(/\/handshake$/, '')}/handshake/stream`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.config.apiKey ? { 'x-rohan-api-key': this.config.apiKey } : {}),
    };

    const response = await fetch(streamUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(proofData),
    });

    if (!response.body) {
      throw new Error('ReadableStream is not supported in current environment.');
    }

    const reader = (response.body as any).getReader();
    const decoder = new TextDecoder();
    let finalReceipt: any = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      const chunkText = decoder.decode(value, { stream: true });
      const lines = chunkText.split('\n').filter(Boolean);

      for (const line of lines) {
        try {
          const event = JSON.parse(line);
          if (onProgress) onProgress(event);
          if (event.stage === 'confirmed') finalReceipt = event;
          if (event.stage === 'error') throw new Error(event.error || 'On-chain stream error');
        } catch (e: any) {
          if (e.message?.includes('On-chain stream error')) throw e;
        }
      }
    }

    if (!finalReceipt) {
      throw new Error('Stream closed before confirmation was received from Midnight Node.');
    }

    return finalReceipt;
  }
}
