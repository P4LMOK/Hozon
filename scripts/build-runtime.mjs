#!/usr/bin/env node
/*
 * MOD HOZON: builds .dist/runtime.js
 * ------------------------------------------------------------------
 * One self-contained JS file that the app (LN-mihon, QuickJS) loads BEFORE any plugin:
 *   - shims for fetch/URL/Headers/TextDecoder/Buffer/synchronous Promise (scripts/hozon-prelude.js)
 *   - the shared plugin libraries (src/libs/*, src/types/*) bundled from source
 *   - the third-party libraries plugins use: cheerio, htmlparser2, domhandler, dayjs, urlencode
 * Plugins stay ordinary compiled files (.js/plugins/**) and are not modified.
 * Afterwards every compiled plugin is loaded in a clean Node JS context (no network) and the result is
 * written to .dist/runtime-report.json (which plugins fail to load).
 * This script NEVER fails the publish: problems are only reported in the job summary.
 * Run by scripts/publish-hozon.sh after `npm run build:manifest`.
 */
import * as esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const SRC_LIBS = path.join(SRC, 'libs');
const SRC_TYPES = path.join(SRC, 'types');
const COMPILED = path.join(ROOT, '.js', 'plugins');
const DIST = path.join(ROOT, '.dist');
const PRELUDE = path.join(ROOT, 'scripts', 'hozon-prelude.js');
const RUNTIME_API_VERSION = 1;
const requireFromRoot = createRequire(path.join(ROOT, 'package.json'));

// Third-party packages provided by the runtime. cjs = exported as a function (not a namespace).
const PACKAGES = [
  { name: 'cheerio', cjs: false },
  { name: 'htmlparser2', cjs: false },
  { name: 'domhandler', cjs: false },
  { name: 'dayjs', cjs: true },
  { name: 'urlencode', cjs: true },
];
const PACKAGE_ROOTS = new Set(PACKAGES.map(p => p.name));

const log = msg => process.stderr.write(msg + '\n');
const exists = p => fs.access(p).then(() => true, () => false);

async function walk(dir, out = []) {
  let entries = [];
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, out);
    else if (e.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function stubProtobuf() {
  return {
    name: 'hozon-stub-protobufjs',
    setup(build) {
      build.onResolve({ filter: /^protobufjs(\/.*)?$/ }, () => ({ path: 'protobufjs', namespace: 'hozon-stub' }));
      build.onLoad({ filter: /.*/, namespace: 'hozon-stub' }, () => ({
        loader: 'js',
        contents: 'export function parse(){ throw new Error("protobuf is not supported in LN-mihon"); } export default {};',
      }));
    },
  };
}


/**
 * Marks 18+ sources in the index (.dist/plugins.json and .dist/plugins.min.json) with "nsfw": true,
 * based on the list of ids in scripts/nsfw.json (a JSON file: ["id1", "id2", ...]).
 * The app hides sources marked nsfw by default.
 */
async function tagNsfw() {
  let ids;
  try {
    ids = new Set(JSON.parse(await fs.readFile(path.join(ROOT, 'scripts', 'nsfw.json'), 'utf8')).map(x => (typeof x === 'string' ? x : x.id)));
  } catch {
    log('- ℹ️ scripts/nsfw.json is missing or unreadable; no 18+ markers');
    return;
  }
  let tagged = 0;
  const unknown = new Set(ids);
  for (const [file, indent] of [['plugins.json', '\t'], ['plugins.min.json', undefined]]) {
    const target = path.join(DIST, file);
    try {
      const list = JSON.parse(await fs.readFile(target, 'utf8'));
      let count = 0;
      for (const item of list) {
        if (ids.has(item.id)) { item.nsfw = true; count++; unknown.delete(item.id); }
        else if (item.nsfw) delete item.nsfw;
      }
      await fs.writeFile(target, JSON.stringify(list, null, indent) + (indent ? '\n' : ''));
      tagged = Math.max(tagged, count);
    } catch (e) {
      log(`- ⚠️ failed to mark 18+ in ${file}: ${e && e.message}`);
    }
  }
  log(`- 18+ markers in the index: ${tagged} sources` + (unknown.size ? ` (ids not found: ${[...unknown].join(', ')})` : ''));
}

async function main() {
  await fs.mkdir(DIST, { recursive: true });
  await tagNsfw();
  const compiledFiles = await walk(COMPILED);

  // 1) scan require() calls in every compiled plugin
  const required = new Map(); // name -> number of plugins
  const sources = new Map();
  for (const f of compiledFiles) {
    const code = await fs.readFile(f, 'utf8');
    sources.set(f, code);
    const seen = new Set();
    for (const m of code.matchAll(/require\((['"])([^'"]+)\1\)/g)) seen.add(m[2]);
    for (const n of seen) required.set(n, (required.get(n) || 0) + 1);
  }

  // 2) modules the runtime provides
  const entries = []; // {key, spec, cjs}
  const libFiles = (await fs.readdir(SRC_LIBS).catch(() => [])).filter(n => n.endsWith('.ts'));
  for (const n of libFiles) {
    const base = n.replace(/\.ts$/, '');
    entries.push({ key: `@libs/${base}`, spec: path.join(SRC_LIBS, n), cjs: false });
  }
  for (const t of ['constants', 'filters', 'plugin', 'types']) {
    const p = path.join(SRC_TYPES, `${t}.ts`);
    if (await exists(p)) entries.push({ key: `types/${t}`, spec: p, cjs: false });
  }
  const missingPkgs = [];
  for (const p of PACKAGES) {
    try { requireFromRoot.resolve(p.name); entries.push({ key: p.name, spec: p.name, cjs: p.cjs }); }
    catch { missingPkgs.push(p.name); }
  }
  // dayjs/plugin/* subpaths used by plugins
  for (const n of required.keys()) {
    if (/^dayjs\/plugin\//.test(n)) {
      try { requireFromRoot.resolve(n); entries.push({ key: n, spec: n, cjs: true }); } catch { /* dilaporkan di bawah */ }
    }
  }
  const provided = new Set(entries.map(e => e.key));
  const isProvided = n => {
    if (provided.has(n)) return true;
    if (/(?:^|\/)types\/(constants|filters|plugin|types)$/.test(n)) return provided.has('types/' + n.split('/').pop());
    return false;
  };
  const unsupported = [...required.entries()]
    .filter(([n]) => !isProvided(n))
    .map(([name, plugins]) => ({ name, plugins }))
    .sort((a, b) => b.plugins - a.plugins);

  // 3) build the entry file and bundle it with esbuild
  let entryJs = `import ${JSON.stringify(PRELUDE)};\n`;
  entries.forEach((e, i) => { entryJs += `import * as m${i} from ${JSON.stringify(e.spec)};\n`; });
  entryJs += 'globalThis.__hozon.register({\n';
  entries.forEach((e, i) => {
    const v = e.cjs ? `(m${i}.default || m${i})` : `Object.assign({}, m${i}, { __esModule: true })`;
    entryJs += `  ${JSON.stringify(e.key)}: ${v},\n`;
  });
  entryJs += '});\n';

  let runtimeCode;
  try {
    const result = await esbuild.build({
      stdin: { contents: entryJs, resolveDir: ROOT, sourcefile: 'hozon-entry.js', loader: 'js' },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'es2016', // lowers async/await to generators that use the global (synchronous) Promise
      write: false,
      minify: true,
      legalComments: 'none',
      logLevel: 'silent',
      absWorkingDir: ROOT,
      conditions: ['browser', 'import', 'module'],
      mainFields: ['browser', 'module', 'main'],
      define: { 'process.env.NODE_ENV': '"production"', global: 'globalThis' },
      alias: { '@libs': SRC_LIBS, '@': SRC },
      plugins: [stubProtobuf()],
    });
    runtimeCode = result.outputFiles[0].text;
  } catch (e) {
    const msgs = (e.errors || []).slice(0, 15).map(x => `- ${x.text} (${x.location ? x.location.file + ':' + x.location.line : '?'})`);
    const text = `Failed to bundle the runtime:\n${msgs.join('\n') || String(e)}`;
    await fs.writeFile(path.join(DIST, 'runtime-error.txt'), text + '\n');
    log(`## Hozon runtime\n❌ ${text}`);
    return;
  }

  const sha256 = crypto.createHash('sha256').update(runtimeCode).digest('hex');
  await fs.writeFile(path.join(DIST, 'runtime.js'), runtimeCode);

  // 4) try loading every plugin in a clean JS engine (no network)
  const host = { fetch: () => JSON.stringify({ error: 'load test: no network' }), bodyText: () => '', bodyBase64: () => '', decode: () => '', log() {}, sleep() {} };
  const failures = [];
  let loaded = 0;
  let ctx;
  try {
    ctx = vm.createContext({ __host: host, Date });
    vm.runInContext(runtimeCode, ctx, { filename: 'runtime.js', timeout: 20000 });
  } catch (e) {
    failures.push({ file: 'runtime.js', error: 'runtime cannot run: ' + (e && e.message) });
    ctx = null;
  }
  if (ctx) {
    for (const [f, code] of sources) {
      ctx.__code = code;
      try {
        vm.runInContext('__hozon.load(__code)', ctx, { timeout: 5000 });
        loaded++;
      } catch (e) {
        failures.push({ file: path.relative(COMPILED, f), error: String((e && e.message) || e).slice(0, 200) });
      }
    }
  }

  const meta = {
    name: 'hozon-runtime',
    apiVersion: RUNTIME_API_VERSION,
    file: 'runtime.js',
    size: Buffer.byteLength(runtimeCode),
    sha256,
    builtAt: new Date().toISOString(),
    modules: entries.map(e => e.key),
  };
  await fs.writeFile(path.join(DIST, 'runtime.json'), JSON.stringify(meta, null, 2) + '\n');
  await fs.writeFile(
    path.join(DIST, 'runtime-report.json'),
    JSON.stringify({ plugins: sources.size, loaded, failedToLoad: failures, unsupportedRequires: unsupported, missingPackages: missingPkgs }, null, 2) + '\n',
  );

  log('## Hozon runtime');
  log(`- runtime.js: ${(meta.size / 1024).toFixed(0)} KB, modules: ${meta.modules.length}`);
  log(`- Plugins that load without network: ${loaded} / ${sources.size}`);
  if (missingPkgs.length) log(`- ⚠️ Packages not installed (skipped): ${missingPkgs.join(', ')}`);
  if (unsupported.length) log(`- ⚠️ require() not available: ${unsupported.slice(0, 15).map(u => `${u.name} (${u.plugins})`).join(', ')}`);
  for (const f of failures.slice(0, 20)) log(`- ❌ ${f.file}: ${f.error}`);
  if (failures.length > 20) log(`- ... and ${failures.length - 20} more (see .dist/runtime-report.json)`);
}

main().catch(e => { log(`❌ build-runtime.mjs failed: ${e && e.stack ? e.stack : e}`); }).finally(() => { process.exitCode = 0; });
