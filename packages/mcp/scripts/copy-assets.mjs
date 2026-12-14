import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mcpRoot = path.resolve(__dirname, '..');
const srcAssets = path.resolve(mcpRoot, '../../contracts/policy-v2');
const destAssets = path.resolve(mcpRoot, 'dist/proving/policy-v2');

if (!fs.existsSync(srcAssets)) {
  throw new Error(`Missing policy-v2 assets at ${srcAssets}`);
}

fs.rmSync(destAssets, { recursive: true, force: true });
fs.mkdirSync(destAssets, { recursive: true });

for (const item of ['contract', 'keys', 'zkir', 'manifest.sha256.json', 'package.json']) {
  const from = path.join(srcAssets, item);
  const to = path.join(destAssets, item);
  if (!fs.existsSync(from)) {
    throw new Error(`Missing policy-v2 artifact: ${from}`);
  }
  fs.cpSync(from, to, { recursive: true });
}

console.log(`[mcp build] Copied policy-v2 ZK assets to ${destAssets}`);
