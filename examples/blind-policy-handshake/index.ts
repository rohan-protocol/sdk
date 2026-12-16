import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { verifyAuditBundle, type RohanAuditBundle } from '@rohan-protocol/sdk';

const require = createRequire(import.meta.url);
const isDryRun = process.argv.includes('--dry-run');

// Secret stays exclusively in process env (never passed into LLM/tool arguments)
const secretBudget = process.env.ROHAN_SECRET_BUDGET || '25000';
const publicMin = process.env.ROHAN_PUBLIC_MIN || '10000';
const publicMax = process.env.ROHAN_PUBLIC_MAX || '50000';

// Resolve rohan-shield entrypoint cross-platform (Windows, macOS, Linux)
const mcpPkgDir = path.dirname(require.resolve('@rohan-protocol/mcp/package.json'));
const mcpServerEntry = path.join(mcpPkgDir, 'dist', 'server.js');

const baseEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string'
  )
);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [mcpServerEntry],
  env: {
    ...baseEnv,
    ROHAN_NETWORK: process.env.ROHAN_NETWORK || 'preprod',
    ROHAN_SECRET_BUDGET: secretBudget,
  },
});

const mcpClient = new Client(
  { name: 'rohan-blind-policy-example', version: '1.0.0' },
  {}
);

async function main() {
  console.log(`Mode: ${isDryRun ? 'DRY RUN (local k=9 ZKIR v3 proof only)' : 'LIVE (Midnight Preprod L1)'}`);
  console.log(`Policy: ${publicMin} <= [ROHAN_SECRET_BUDGET] <= ${publicMax}`);

  await mcpClient.connect(transport);

  try {
    const result = await mcpClient.callTool({
      name: 'rohan_prove_policy_handshake',
      arguments: {
        actionSummary: 'Vendor Escrow Budget Compliance',
        secretEnvVar: 'ROHAN_SECRET_BUDGET',
        publicMin,
        publicMax,
        dryRun: isDryRun,
      },
    });

    if (result.isError) {
      throw new Error(`MCP tool returned error: ${JSON.stringify(result.structuredContent ?? result.content)}`);
    }

    const data = result.structuredContent as Record<string, any>;
    console.log('\n=== MCP Tool Output ===');
    console.log({
      status: data.status,
      settledOnChain: data.settledOnChain ?? true,
      secretSource: data.secretSource,
      proveDurationMs: data.proveDurationMs,
      publicCommitmentHex: data.publicCommitmentHex,
      intentHash: data.intentHash,
    });

    if (isDryRun) {
      console.log('\nDry run complete (0 network requests, 0 gas).');
      return;
    }

    const bundle = data.auditBundle as RohanAuditBundle;
    const bundlePath = path.resolve('audit-bundle.json');
    fs.writeFileSync(bundlePath, JSON.stringify(bundle, null, 2));

    const offlineAudit = await verifyAuditBundle(bundle);
    console.log('\n=== Offline AuditBundle Verification ===');
    console.log(offlineAudit);
    console.log(`\nSaved ${bundlePath}`);
    console.log('Counterpart on-chain check:');
    console.log('  npx -y --package=@rohan-protocol/mcp@0.9.0 rohan-shield verify ./audit-bundle.json --online');
  } finally {
    await mcpClient.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
