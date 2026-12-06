// Test-only resolver/TS transform. Production uses the host's ordinary extension loader.
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('../', import.meta.url)));
const discoveredRoot = resolve(repoRoot, '../../../Coopanion/resources/app/build/cortico');
const root = resolve(process.env.CORTICO_COMPANION_ROOT ?? discoveredRoot);
if (!existsSync(resolve(root, 'src/providers/base.ts'))) {
  throw new Error('Set CORTICO_COMPANION_ROOT to the installed Cortico framework (read only)');
}
if (typeof registerHooks !== 'function' || typeof stripTypeScriptTypes !== 'function') {
  throw new Error('Host integration tests require Node >=22.15 with registerHooks/stripTypeScriptTypes');
}
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('cortico/')) {
      return next(pathToFileURL(resolve(root, 'src', specifier.slice(8))).href, context);
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (process.env.NATIVE_TOOL_ARGS_MUTATION === '1' && /\/src\/tool-args\.js$/.test(url)) {
      return { format: 'module', shortCircuit: true,
        source: 'export function parseToolArgs(raw) { try { return JSON.parse(raw || "{}"); } catch { return null; } }' };
    }
    if (url.startsWith('file:') && url.endsWith('.ts')) {
      return { format: 'module', shortCircuit: true,
        source: stripTypeScriptTypes(readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform', sourceUrl: url }) };
    }
    return next(url, context);
  },
});
process.env.CORTICO_COMPANION_ROOT = root;
process.env.CORTICO_HOME ??= resolve('.work/test-home');
process.env.CORTICO_EXTENSIONS_DIR ??= resolve('.work/test-extensions');
