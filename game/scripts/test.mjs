// Bundles each test/*.test.ts with esbuild and runs its cases. Exit 1 on any failure.
import { build } from 'esbuild';
import { readdirSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const files = readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.ts') && (!only || f.includes(only)) && (only || !f.includes('tournament')));
const out = path.join(root, '.test-build');
mkdirSync(out, { recursive: true });
let pass = 0, fail = 0;
for (const f of files) {
  const outfile = path.join(out, f.replace(/\.ts$/, '.mjs'));
  await build({ entryPoints: [path.join(root, 'test', f)], bundle: true, format: 'esm', platform: 'neutral', outfile, logLevel: 'error', loader: { '.json': 'json' } });
  const mod = await import(pathToFileURL(outfile).href + '?t=' + Date.now());
  const list = mod.__cases ?? [];
  for (const c of list) {
    const t0 = performance.now();
    try { await c.fn(); pass++; console.log(`  ok   ${f} :: ${c.name} (${(performance.now() - t0).toFixed(0)} ms)`); }
    catch (e) { fail++; console.log(`  FAIL ${f} :: ${c.name}\n       ${e && e.message}`); }
  }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
