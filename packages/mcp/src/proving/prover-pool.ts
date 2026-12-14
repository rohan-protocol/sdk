import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import {
  resolveDefaultPolicyAssetsDir,
  resolveDefaultZkCacheDir,
} from './key-material-cache.js';
import type {
  PolicyProveInput,
  PolicyProveResult,
  ProveWorkerRequest,
  ProveWorkerResponse,
  ProvingMode,
} from './types.js';

export interface ProverPoolOptions {
  readonly mode?: ProvingMode;
  readonly maxConcurrency?: number;
  readonly timeoutMs?: number;
  readonly assetsDir?: string;
  readonly cacheDir?: string;
}

export interface ProveWithProgressOptions {
  readonly input: PolicyProveInput;
  readonly onProgress?: (elapsedMs: number) => void;
}

interface QueuedTask {
  opts: ProveWithProgressOptions;
  resolve: (result: PolicyProveResult) => void;
  reject: (err: Error) => void;
}

export class RohanWasmProverPool {
  private readonly mode: ProvingMode;
  private readonly maxConcurrency: number;
  private readonly timeoutMs: number;
  private readonly assetsDir: string;
  private readonly cacheDir: string;
  private readonly workerUrl: URL;

  private activeJobs = 0;
  private warmWorker: Worker | null = null;
  private readonly queue: QueuedTask[] = [];

  constructor(options: ProverPoolOptions = {}) {
    this.mode = options.mode ?? 'ephemeral';
    this.maxConcurrency = options.maxConcurrency ?? 1;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.assetsDir = options.assetsDir ?? resolveDefaultPolicyAssetsDir();
    this.cacheDir = options.cacheDir ?? resolveDefaultZkCacheDir();
    this.workerUrl = new URL('./prover.worker.js', import.meta.url);
  }

  provePolicyHandshake(
    input: PolicyProveInput,
    onProgress?: (elapsedMs: number) => void,
  ): Promise<PolicyProveResult> {
    return new Promise((resolve, reject) => {
      this.queue.push({ opts: { input, onProgress }, resolve, reject });
      this.drainQueue();
    });
  }

  async shutdown(): Promise<void> {
    if (this.warmWorker) {
      await this.warmWorker.terminate();
      this.warmWorker = null;
    }
  }

  private drainQueue(): void {
    while (this.activeJobs < this.maxConcurrency && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.activeJobs++;
      this.executeTask(task)
        .then(task.resolve, task.reject)
        .finally(() => {
          this.activeJobs--;
          this.drainQueue();
        });
    }
  }

  private async executeTask(task: QueuedTask): Promise<PolicyProveResult> {
    const { input, onProgress } = task.opts;
    const jobId = randomUUID();
    const worker =
      this.mode === 'warm'
        ? (this.warmWorker ??= new Worker(this.workerUrl, { execArgv: [] }))
        : new Worker(this.workerUrl, { execArgv: [] });

    const startedAt = Date.now();
    const heartbeat = onProgress
      ? setInterval(() => onProgress(Date.now() - startedAt), 2_000)
      : null;

    try {
      return await new Promise<PolicyProveResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          if (this.warmWorker === worker) this.warmWorker = null;
          void worker.terminate();
          reject(new Error(`WASM_PROVER_TIMEOUT: Proving timed out after ${this.timeoutMs}ms.`));
        }, this.timeoutMs);

        const onMessage = (msg: ProveWorkerResponse) => {
          if (msg.jobId !== jobId) return;
          cleanup();
          if (
            !msg.ok ||
            !msg.finalizedTxBuffer ||
            !msg.txHash ||
            !msg.publicCommitment ||
            !msg.publicCommitmentHex
          ) {
            reject(new Error(msg.error ?? 'Unknown WASM proving failure'));
            return;
          }
          const bytes = new Uint8Array(msg.finalizedTxBuffer);
          resolve({
            finalizedTxBytes: bytes,
            finalizedTxBase64: Buffer.from(bytes).toString('base64'),
            txHash: msg.txHash,
            publicCommitment: msg.publicCommitment,
            publicCommitmentHex: msg.publicCommitmentHex,
            commRandHex: msg.commRandHex ?? '',
            ...(msg.disclosureSaltHex ? { disclosureSaltHex: msg.disclosureSaltHex } : {}),
            durationMs: msg.durationMs,
          });
        };

        const onError = (err: Error) => {
          cleanup();
          if (this.warmWorker === worker) this.warmWorker = null;
          reject(err);
        };

        const onExit = (code: number) => {
          cleanup();
          if (this.warmWorker === worker) this.warmWorker = null;
          reject(new Error(`Prover worker exited prematurely with code ${code}`));
        };

        const cleanup = () => {
          clearTimeout(timer);
          worker.off('message', onMessage);
          worker.off('error', onError);
          worker.off('exit', onExit);
        };

        worker.on('message', onMessage);
        worker.on('error', onError);
        worker.on('exit', onExit);

        const request: ProveWorkerRequest = {
          jobId,
          input,
          assetsDir: this.assetsDir,
          cacheDir: this.cacheDir,
        };
        worker.postMessage(request);
      });
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (this.mode === 'ephemeral') {
        await worker.terminate();
      }
    }
  }
}
