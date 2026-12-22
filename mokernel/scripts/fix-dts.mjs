// Post-build fix: rewriteRelativeImportExtensions does not rewrite .ts → .js in .d.ts files.
// This script recursively finds all .d.ts files in dist/ and rewrites relative import paths from .ts to .js.
// Run after `tsc -p tsconfig.json` via the build script.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const distDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');

async function findDtsFiles(dir) {
  const results = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...await findDtsFiles(full));
    } else if (entry.name.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results;
}

try {
  const files = await findDtsFiles(distDir);
  let changed = 0;
  for (const file of files) {
    const raw = await fs.readFile(file, 'utf8');
    const fixed = raw.replace(/from\s+'(\.\.?\/[^']+)\.ts'/g, "from '$1.js'");
    if (fixed !== raw) {
      await fs.writeFile(file, fixed, 'utf8');
      changed++;
    }
  }
  if (changed > 0) {
    console.log(`[fix-dts] Rewrote .ts → .js in ${changed} .d.ts file(s)`);
  } else {
    console.log('[fix-dts] No changes needed in .d.ts files');
  }
} catch (error) {
  console.error('[fix-dts] Failed:', error.message);
  process.exit(1);
}
