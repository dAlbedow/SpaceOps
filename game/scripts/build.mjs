// Builds dist/spaceops.html: one self-contained page (worker source inlined as a string).
import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const common = { bundle: true, write: false, format: 'iife', target: 'es2020', minify: true, legalComments: 'none', logLevel: 'error' };
const wk = await build({ ...common, entryPoints: [path.join(root, 'src/ui/worker.ts')] });
const workerSrc = wk.outputFiles[0].text;
const app = await build({ ...common, entryPoints: [path.join(root, 'src/ui/main.ts')], define: { __WORKER_SRC__: JSON.stringify(workerSrc) } });
const css = readFileSync(path.join(root, 'src/ui/style.css'), 'utf8');
let html = readFileSync(path.join(root, 'src/ui/index.html'), 'utf8');
html = html.replace('/*CSS*/', () => css).replace('/*JS*/', () => app.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
mkdirSync(path.join(root, 'dist'), { recursive: true });
writeFileSync(path.join(root, 'dist/spaceops.html'), html);
console.log(`dist/spaceops.html ${(html.length / 1024).toFixed(0)} KB (worker ${(workerSrc.length / 1024).toFixed(0)} KB)`);
