#!/usr/bin/env node
/*
 * MOD HOZON: membangun .dist/runtime.js
 * ------------------------------------------------------------------
 * Satu berkas JS mandiri yang dimuat aplikasi (LN-mihon, QuickJS) SEBELUM plugin:
 *   - shim fetch/URL/Headers/TextDecoder/Buffer/Promise sinkron (scripts/hozon-prelude.js)
 *   - pustaka bersama plugin (src/libs/*, src/types/*) yang dibundel dari sumber asli
 *   - pustaka pihak ketiga yang dipakai plugin: cheerio, htmlparser2, domhandler, dayjs, urlencode
 * Plugin tetap berkas hasil kompilasi biasa (.js/plugins/**), tidak diubah.
 * Setelah itu semua plugin hasil kompilasi dicoba dimuat di mesin JS Node (tanpa jaringan)
 * dan hasilnya ditulis ke .dist/runtime-report.json (plugin mana yang tidak bisa dimuat).
 * Skrip ini TIDAK PERNAH membuat publikasi gagal: galat hanya dilaporkan di ringkasan.
 * Dijalankan oleh scripts/publish-hozon.sh setelah `npm run build:manifest`.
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

// paket pihak ketiga yang disediakan runtime. cjs = diekspor sebagai fungsi (bukan namespace).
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
        contents: 'export function parse(){ throw new Error("protobuf tidak didukung di LN-mihon"); } export default {};',
      }));
    },
  };
}


/**
 * Menandai sumber 18+ di indeks (.dist/plugins.json dan .dist/plugins.min.json) dengan "nsfw": true,
 * berdasarkan daftar id di scripts/nsfw.json (berkas JSON: ["id1", "id2", ...]).
 * Aplikasi menyembunyikan sumber bertanda nsfw secara bawaan.
 */
async function tagNsfw() {
  let ids;
  try {
    ids = new Set(JSON.parse(await fs.readFile(path.join(ROOT, 'scripts', 'nsfw.json'), 'utf8')).map(x => (typeof x === 'string' ? x : x.id)));
  } catch {
    log('- ℹ️ scripts/nsfw.json tidak ada atau tidak terbaca; tidak ada penanda 18+');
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
      log(`- ⚠️ gagal menandai 18+ di ${file}: ${e && e.message}`);
    }
  }
  log(`- Penanda 18+ di indeks: ${tagged} sumber` + (unknown.size ? ` (id tidak ditemukan: ${[...unknown].join(', ')})` : ''));
}

async function main() {
  await fs.mkdir(DIST, { recursive: true });
  await tagNsfw();
  const compiledFiles = await walk(COMPILED);

  // 1) pindai require() di semua plugin hasil kompilasi
  const required = new Map(); // nama -> jumlah plugin
  const sources = new Map();
  for (const f of compiledFiles) {
    const code = await fs.readFile(f, 'utf8');
    sources.set(f, code);
    const seen = new Set();
    for (const m of code.matchAll(/require\((['"])([^'"]+)\1\)/g)) seen.add(m[2]);
    for (const n of seen) required.set(n, (required.get(n) || 0) + 1);
  }

  // 2) daftar modul yang disediakan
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
  // subpath dayjs/plugin/* yang dipakai plugin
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

  // 3) susun berkas masuk dan bundel dengan esbuild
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
      target: 'es2016', // menurunkan async/await ke generator yang memakai Promise global (sinkron)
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
    const text = `Gagal membundel runtime:\n${msgs.join('\n') || String(e)}`;
    await fs.writeFile(path.join(DIST, 'runtime-error.txt'), text + '\n');
    log(`## Runtime Hozon\n❌ ${text}`);
    return;
  }

  const sha256 = crypto.createHash('sha256').update(runtimeCode).digest('hex');
  await fs.writeFile(path.join(DIST, 'runtime.js'), runtimeCode);

  // 4) uji muat semua plugin di mesin JS bersih (tanpa jaringan)
  const host = { fetch: () => JSON.stringify({ error: 'uji muat: tanpa jaringan' }), bodyText: () => '', bodyBase64: () => '', decode: () => '', log() {}, sleep() {} };
  const failures = [];
  let loaded = 0;
  let ctx;
  try {
    ctx = vm.createContext({ __host: host, Date });
    vm.runInContext(runtimeCode, ctx, { filename: 'runtime.js', timeout: 20000 });
  } catch (e) {
    failures.push({ file: 'runtime.js', error: 'runtime tidak bisa dijalankan: ' + (e && e.message) });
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

  log('## Runtime Hozon');
  log(`- runtime.js: ${(meta.size / 1024).toFixed(0)} KB, modul: ${meta.modules.length}`);
  log(`- Plugin yang bisa dimuat tanpa jaringan: ${loaded} / ${sources.size}`);
  if (missingPkgs.length) log(`- ⚠️ Paket tidak terpasang (dilewati): ${missingPkgs.join(', ')}`);
  if (unsupported.length) log(`- ⚠️ require() tidak tersedia: ${unsupported.slice(0, 15).map(u => `${u.name} (${u.plugins})`).join(', ')}`);
  for (const f of failures.slice(0, 20)) log(`- ❌ ${f.file}: ${f.error}`);
  if (failures.length > 20) log(`- ... dan ${failures.length - 20} lagi (lihat .dist/runtime-report.json)`);
}

main().catch(e => { log(`❌ build-runtime.mjs gagal: ${e && e.stack ? e.stack : e}`); }).finally(() => { process.exitCode = 0; });
