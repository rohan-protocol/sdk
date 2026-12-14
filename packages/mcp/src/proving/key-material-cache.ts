import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KeyMaterialProvider, ProvingKeyMaterial } from '@midnightntwrk/zkir-v3';

export interface PinnedSrsSpec {
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
}

export const PINNED_SRS_PARAMS: Record<number, PinnedSrsSpec> = {
  9: {
    url: 'https://srs.midnight.network/bls_midnight_2p9',
    bytes: 98692,
    sha256: 'b9009f1098bcefffec3c461ab3a5e3a17f7e5599f0f08c70fcdc55a89227bcbd',
  },
};

interface ArtifactManifest {
  contract: string;
  k: number;
  files: Record<string, { bytes: number; sha256: string }>;
}

export function resolveDefaultPolicyAssetsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const distAssets = path.resolve(here, 'policy-v2');
  return distAssets;
}

export function resolveDefaultZkCacheDir(): string {
  const override = process.env.ROHAN_ZK_CACHE_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), '.cache', 'rohan', 'zk-v9');
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').toLowerCase();
}

export class CachedKeyMaterialProvider implements KeyMaterialProvider {
  private readonly keyCache = new Map<string, ProvingKeyMaterial>();
  private readonly paramsCache = new Map<number, Uint8Array>();
  private readonly inFlightParams = new Map<number, Promise<Uint8Array>>();
  private manifest: ArtifactManifest | null = null;

  constructor(
    private readonly assetsDir: string = resolveDefaultPolicyAssetsDir(),
    private readonly cacheDir: string = resolveDefaultZkCacheDir(),
  ) {}

  private loadManifest(): ArtifactManifest {
    if (this.manifest) return this.manifest;
    const raw = readFileSync(path.join(this.assetsDir, 'manifest.sha256.json'), 'utf8');
    this.manifest = JSON.parse(raw) as ArtifactManifest;
    return this.manifest;
  }

  private readVerifiedAsset(relPath: string): Uint8Array {
    const manifest = this.loadManifest();
    const spec = manifest.files[relPath];
    if (!spec) {
      throw new Error(`ZK_MANIFEST_MISSING: Entry ${relPath} not found in manifest.sha256.json.`);
    }
    const absPath = path.resolve(this.assetsDir, relPath);
    if (!absPath.startsWith(path.resolve(this.assetsDir) + path.sep)) {
      throw new Error(`PATH_TRAVERSAL_BLOCKED: ${relPath}`);
    }
    const bytes = new Uint8Array(readFileSync(absPath));
    if (bytes.byteLength !== spec.bytes || sha256Hex(bytes) !== spec.sha256.toLowerCase()) {
      throw new Error(`ZK_ARTIFACT_CORRUPTED: SHA-256 or byte size mismatch for ${relPath}.`);
    }
    return bytes;
  }

  async lookupKey(keyLocation: string): Promise<ProvingKeyMaterial | undefined> {
    if (keyLocation !== 'prove_policy_handshake') {
      return undefined;
    }
    const cached = this.keyCache.get(keyLocation);
    if (cached) return cached;

    const material: ProvingKeyMaterial = {
      proverKey: this.readVerifiedAsset('keys/prove_policy_handshake.prover'),
      verifierKey: this.readVerifiedAsset('keys/prove_policy_handshake.verifier'),
      ir: this.readVerifiedAsset('zkir/prove_policy_handshake.bzkir'),
    };
    this.keyCache.set(keyLocation, material);
    return material;
  }

  async getParams(k: number): Promise<Uint8Array> {
    if (!Number.isInteger(k) || k < 1 || k > 30) {
      throw new Error(`INVALID_SRS_K: Invalid parameter degree k=${k}`);
    }
    const memHit = this.paramsCache.get(k);
    if (memHit) return memHit;

    const inFlight = this.inFlightParams.get(k);
    if (inFlight) return inFlight;

    const task = this.loadOrFetchParams(k).finally(() => {
      this.inFlightParams.delete(k);
    });
    this.inFlightParams.set(k, task);
    return task;
  }

  private async loadOrFetchParams(k: number): Promise<Uint8Array> {
    const spec = PINNED_SRS_PARAMS[k];
    if (!spec) {
      throw new Error(`UNSUPPORTED_SRS_K: No pinned SHA-256 SRS manifest for k=${k}`);
    }

    const fileName = `bls_midnight_2p${k}`;
    const absPath = path.resolve(this.cacheDir, fileName);
    if (!absPath.startsWith(path.resolve(this.cacheDir) + path.sep)) {
      throw new Error(`PATH_TRAVERSAL_BLOCKED: ${fileName}`);
    }

    // 1. Try disk cache first
    try {
      const diskBytes = new Uint8Array(readFileSync(absPath));
      if (
        diskBytes.byteLength === spec.bytes &&
        sha256Hex(diskBytes) === spec.sha256.toLowerCase()
      ) {
        this.paramsCache.set(k, diskBytes);
        return diskBytes;
      }
      unlinkSync(absPath);
    } catch {
      // Cache miss -> download
    }

    // 2. Fetch from pinned Midnight SRS URL, verify SHA-256, and atomically store on disk
    const res = await fetch(spec.url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) {
      throw new Error(`SRS_DOWNLOAD_FAILED: HTTP ${res.status} fetching ${spec.url}`);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength !== spec.bytes || sha256Hex(bytes) !== spec.sha256.toLowerCase()) {
      throw new Error(
        `SRS_INTEGRITY_FAILED: Downloaded bls_midnight_2p${k} failed size/SHA-256 verification.`,
      );
    }

    mkdirSync(path.dirname(absPath), { recursive: true });
    const tmpPath = `${absPath}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(tmpPath, bytes, { mode: 0o600 });
    renameSync(tmpPath, absPath);

    this.paramsCache.set(k, bytes);
    return bytes;
  }
}
