export const POLICY_V2_DEFAULT_CONTRACT_ADDRESS =
  '68c4804c87b04e78846ff62769b289e2d2920d2cce5b1f087e6d2d32f6ce388a';

export const SECRET_ENV_NAME_REGEX = /^ROHAN_SECRET_[A-Z0-9_]{1,48}$/;
const UINT64_MAX = 18446744073709551615n;
const ENV_FAIL_WINDOW_MS = 60 * 60 * 1000;
const ENV_MAX_FAILS_PER_HOUR = 5;

const secretEnvFailTracker = new Map<string, { count: number; windowStart: number }>();

export function resetSecretEnvFailTracker(): void {
  secretEnvFailTracker.clear();
}

function recordSecretEnvFailure(envName: string, nowMs: number): void {
  const entry = secretEnvFailTracker.get(envName);
  if (!entry || nowMs - entry.windowStart >= ENV_FAIL_WINDOW_MS) {
    secretEnvFailTracker.set(envName, { count: 1, windowStart: nowMs });
  } else {
    entry.count++;
  }
}

function isSecretEnvRateLimited(envName: string, nowMs: number): boolean {
  const entry = secretEnvFailTracker.get(envName);
  if (!entry) return false;
  if (nowMs - entry.windowStart >= ENV_FAIL_WINDOW_MS) {
    secretEnvFailTracker.delete(envName);
    return false;
  }
  return entry.count >= ENV_MAX_FAILS_PER_HOUR;
}

export const ROHAN_POLICY_HANDSHAKE_TOOL_SCHEMA = {
  name: 'rohan_prove_policy_handshake',
  description:
    'Generates a client-side ZKIR v3 PLONK zero-knowledge range proof (publicMin <= secretAmount <= publicMax) in an isolated Node.js worker thread without revealing the secret to the relayer, counterparty, or ledger, then settles via gasless DUST sponsorship. Usage guidelines:\n- Prefer secretEnvVar (e.g. "ROHAN_SECRET_BUDGET") over direct secretAmount whenever the secret should stay out of LLM prompt context.\n- Use for confidential numeric compliance proofs (e.g. budget, bid, or escrow limits); for simple JSON digest commitments use rohan_execute_handshake.\n- Set dryRun: true to verify local proving and SRS caching (~1.4s warm, 97 KB bls_midnight_2p9 cached) with zero network calls or credits.\n- On HTTP 409 STALE_CONTRACT_STATE, the client automatically fetches fresh state and retries up to 2 times.',
  inputSchema: {
    type: 'object',
    properties: {
      actionSummary: {
        type: 'string',
        minLength: 1,
        description: 'Required public high-level action label (never include secret values here).',
      },
      secretAmount: {
        type: 'string',
        pattern: '^[0-9]{1,20}$',
        description: 'Direct confidential uint64 decimal string (e.g. "25000"). Mutually exclusive with secretEnvVar. Evaluated only in local worker RAM.',
      },
      secretEnvVar: {
        type: 'string',
        pattern: '^ROHAN_SECRET_[A-Z0-9_]{1,48}$',
        description: 'Optional local environment variable name matching ROHAN_SECRET_* holding the confidential uint64 value. Mutually exclusive with secretAmount; keeps the value out of LLM context.',
      },
      publicMin: {
        type: 'string',
        pattern: '^[0-9]{1,20}$',
        description: 'Public lower bound (inclusive) as uint64 decimal string (e.g. "10000").',
      },
      publicMax: {
        type: 'string',
        pattern: '^[0-9]{1,20}$',
        description: 'Public upper bound (inclusive) as uint64 decimal string (e.g. "50000").',
      },
      agentId: {
        type: 'string',
        description: "Optional Sovereign Agent DID. Defaults to the local signer's DID and must match it when provided.",
      },
      counterpartyId: {
        type: 'string',
        description: 'Optional counterparty agent identifier.',
      },
      contractAddress: {
        type: 'string',
        pattern: '^(?:0x)?[0-9a-fA-F]{64}$',
        description: 'Optional V2 policy contract address (defaults to preprod 68c4804c...).',
      },
      dryRun: {
        type: 'boolean',
        description: 'If true, generates and binds the ZK proof locally without submitting to the relayer. Defaults to false.',
      },
      includeDisclosureSalt: {
        type: 'boolean',
        description: 'If true, includes the 31-byte transientCommit secret salt (disclosureSaltHex) for later selective disclosure to an auditor. Warning: sharing it allows brute-forcing narrow [publicMin, publicMax] intervals. Defaults to false.',
      },
    },
    required: ['actionSummary', 'publicMin', 'publicMax'],
    additionalProperties: false,
  },
} as const;

export interface ParsedPolicyArgs {
  actionSummary: string;
  secretAmount: string;
  secretSource: 'direct' | 'env_var';
  publicMin: string;
  publicMax: string;
  contractAddress?: string;
  dryRun: boolean;
  includeDisclosureSalt: boolean;
}

function parseUint64Input(value: unknown, fieldName: string): { text: string; num: bigint } | { error: string } {
  let raw: string;
  if (typeof value === 'string') {
    raw = value.trim();
  } else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    raw = String(value);
  } else {
    return { error: `INVALID_ARGUMENTS: ${fieldName} must be a non-negative uint64 decimal string.` };
  }

  if (!/^[0-9]{1,20}$/.test(raw)) {
    return { error: `INVALID_ARGUMENTS: ${fieldName} must contain only digits (uint64).` };
  }
  const num = BigInt(raw);
  if (num < 0n || num > UINT64_MAX) {
    return { error: `INVALID_ARGUMENTS: ${fieldName} exceeds uint64 range (0..18446744073709551615).` };
  }
  return { text: num.toString(), num };
}

export function validatePolicyHandshakeArguments(
  args: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
  nowMs: number = Date.now(),
): { ok: true; parsed: ParsedPolicyArgs } | { ok: false; code: string; error: string } {
  const allowed = new Set([
    'actionSummary',
    'secretAmount',
    'secretEnvVar',
    'publicMin',
    'publicMax',
    'agentId',
    'counterpartyId',
    'contractAddress',
    'dryRun',
    'includeDisclosureSalt',
  ]);
  if (Object.keys(args).some((k) => !allowed.has(k))) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENTS',
      error: 'INVALID_ARGUMENTS: Unsupported property in rohan_prove_policy_handshake arguments.',
    };
  }

  if (typeof args.actionSummary !== 'string' || args.actionSummary.trim().length === 0) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENTS',
      error: 'INVALID_ARGUMENTS: actionSummary is required and cannot be empty.',
    };
  }

  if (args.dryRun !== undefined && typeof args.dryRun !== 'boolean') {
    return {
      ok: false,
      code: 'INVALID_ARGUMENTS',
      error: 'INVALID_ARGUMENTS: dryRun must be a boolean when provided.',
    };
  }

  if (args.includeDisclosureSalt !== undefined && typeof args.includeDisclosureSalt !== 'boolean') {
    return {
      ok: false,
      code: 'INVALID_ARGUMENTS',
      error: 'INVALID_ARGUMENTS: includeDisclosureSalt must be a boolean when provided.',
    };
  }

  let normalizedContract: string | undefined;
  if (args.contractAddress !== undefined) {
    if (typeof args.contractAddress !== 'string') {
      return {
        ok: false,
        code: 'INVALID_ARGUMENTS',
        error: 'INVALID_ARGUMENTS: contractAddress must be a 64-char hex string.',
      };
    }
    const clean = args.contractAddress.replace(/^0x/i, '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(clean)) {
      return {
        ok: false,
        code: 'INVALID_ARGUMENTS',
        error: 'INVALID_ARGUMENTS: contractAddress must be a 64-char hex string.',
      };
    }
    normalizedContract = clean;
  }

  const hasDirect = args.secretAmount !== undefined;
  const hasEnv = args.secretEnvVar !== undefined;
  if (hasDirect === hasEnv) {
    return {
      ok: false,
      code: 'INVALID_ARGUMENTS',
      error: 'INVALID_ARGUMENTS: Provide exactly one of secretAmount or secretEnvVar.',
    };
  }

  const minParsed = parseUint64Input(args.publicMin, 'publicMin');
  if ('error' in minParsed) return { ok: false, code: 'INVALID_ARGUMENTS', error: minParsed.error };

  const maxParsed = parseUint64Input(args.publicMax, 'publicMax');
  if ('error' in maxParsed) return { ok: false, code: 'INVALID_ARGUMENTS', error: maxParsed.error };

  if (minParsed.num > maxParsed.num) {
    return {
      ok: false,
      code: 'INVALID_POLICY_RANGE',
      error: 'INVALID_POLICY_RANGE: publicMin must be less than or equal to publicMax.',
    };
  }

  let secretParsed: { text: string; num: bigint };
  let secretSource: 'direct' | 'env_var';

  if (hasEnv) {
    if (typeof args.secretEnvVar !== 'string' || !SECRET_ENV_NAME_REGEX.test(args.secretEnvVar)) {
      return {
        ok: false,
        code: 'INVALID_SECRET_ENV_PREFIX',
        error: 'INVALID_SECRET_ENV_PREFIX: secretEnvVar must match /^ROHAN_SECRET_[A-Z0-9_]{1,48}$/.',
      };
    }
    const envName = args.secretEnvVar;
    if (isSecretEnvRateLimited(envName, nowMs)) {
      return {
        ok: false,
        code: 'SECRET_ENV_RATE_LIMITED',
        error: `SECRET_ENV_RATE_LIMITED: Too many failed policy range probes for ${envName}. Try again later.`,
      };
    }

    const rawEnvVal = env[envName];
    if (typeof rawEnvVal !== 'string' || rawEnvVal.trim().length === 0) {
      recordSecretEnvFailure(envName, nowMs);
      return {
        ok: false,
        code: 'MISSING_SECRET_ENV',
        error: `MISSING_SECRET_ENV: Environment variable ${envName} is not set or empty.`,
      };
    }

    const parsedEnv = parseUint64Input(rawEnvVal, envName);
    if ('error' in parsedEnv) {
      recordSecretEnvFailure(envName, nowMs);
      return {
        ok: false,
        code: 'INVALID_SECRET_ENV_VALUE',
        error: `INVALID_SECRET_ENV_VALUE: ${envName} does not contain a valid unsigned uint64 decimal integer.`,
      };
    }
    secretParsed = parsedEnv;
    secretSource = 'env_var';

    if (secretParsed.num < minParsed.num || secretParsed.num > maxParsed.num) {
      recordSecretEnvFailure(envName, nowMs);
      return {
        ok: false,
        code: 'POLICY_VIOLATION',
        error: `POLICY_VIOLATION: Secret from ${envName} does not satisfy [${minParsed.text}, ${maxParsed.text}].`,
      };
    }
  } else {
    const direct = parseUint64Input(args.secretAmount, 'secretAmount');
    if ('error' in direct) return { ok: false, code: 'INVALID_ARGUMENTS', error: direct.error };
    secretParsed = direct;
    secretSource = 'direct';

    if (secretParsed.num < minParsed.num || secretParsed.num > maxParsed.num) {
      return {
        ok: false,
        code: 'POLICY_VIOLATION',
        error: `POLICY_VIOLATION: secretAmount does not satisfy [${minParsed.text}, ${maxParsed.text}].`,
      };
    }
  }

  return {
    ok: true,
    parsed: {
      actionSummary: args.actionSummary.trim(),
      secretAmount: secretParsed.text,
      secretSource,
      publicMin: minParsed.text,
      publicMax: maxParsed.text,
      contractAddress: normalizedContract,
      dryRun: args.dryRun === true,
      includeDisclosureSalt: args.includeDisclosureSalt === true,
    },
  };
}
