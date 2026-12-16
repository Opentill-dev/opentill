// Build the checkout and dashboard into dist/ (served by the worker as static assets).
//   dist/checkout.html, dist/dashboard.html   page templates (the worker fills in the config and adds headers)
//   dist/static/*.js, *.css, favicon.svg      scripts and styles, same-origin, no inline code
//   dist/static/fonts/*.woff2, OFL-*.txt      self-hosted fonts (copied from @fontsource) and their licenses
//   dist/static/LICENSE.txt, NOTICE.txt, THIRD-PARTY-LICENSES.txt   the AGPL text, the notices, bundled packages' licences
//   dist/_headers                             asset headers (Cloudflare static assets)
import { build } from 'esbuild';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = `${root}dist`;
rmSync(dist, { recursive: true, force: true });
mkdirSync(`${dist}/static`, { recursive: true });

const common = { bundle: true, minify: true, target: 'es2022', legalComments: 'none', logLevel: 'info', absWorkingDir: root };
const scripts = await build({
  ...common,
  entryPoints: { checkout: 'src/checkout/main.ts', dashboard: 'src/dashboard/main.ts', theme: 'src/dashboard/theme-boot.ts', shop: 'src/shop/main.ts', pay: 'src/pay/main.ts' },
  outdir: 'dist/static',
  format: 'iife',
  sourcemap: false,
  metafile: true,
});
await build({
  ...common,
  entryPoints: { checkout: 'public/checkout.css', dashboard: 'public/dashboard.css', shop: 'public/shop.css', pay: 'public/pay.css' },
  outdir: 'dist/static',
  external: ['/static/*'], // the font files, copied below
});
for (const f of ['checkout.html', 'dashboard.html', 'shop.html', 'pay.html']) cpSync(`${root}public/${f}`, `${dist}/${f}`);
cpSync(`${root}public/favicon.svg`, `${dist}/static/favicon.svg`);
// O-14: the licence and notices ship with the build.
cpSync(`${root}../../LICENSE`, `${dist}/static/LICENSE.txt`);
cpSync(`${root}../../NOTICE`, `${dist}/static/NOTICE.txt`);
// Every npm package bundled into the scripts, with its licence file (MIT and similar require the notice to ship).
{
  const pkgs = new Map();
  for (const input of Object.keys(scripts.metafile.inputs)) {
    const m = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (m) pkgs.set(m[1], true);
  }
  const parts = ['Third-party software bundled into /static/checkout.js and /static/dashboard.js.\n'];
  for (const dir of [...pkgs.keys()].sort()) {
    const abs = `${root}${dir}`;
    const meta = JSON.parse(readFileSync(`${abs}/package.json`, 'utf8'));
    const file = readdirSync(abs).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
    parts.push(`\n==== ${meta.name}@${meta.version} (${meta.license ?? 'see below'}) ====\n`);
    parts.push(file ? readFileSync(`${abs}/${file}`, 'utf8') : `No licence file in the package; package.json says: ${meta.license ?? 'nothing'}\n`);
  }
  writeFileSync(`${dist}/static/THIRD-PARTY-LICENSES.txt`, parts.join(''));
}

// Fonts: only the files public/fonts.css names (Latin subset, WOFF2), plus the OFL texts.
const require = createRequire(import.meta.url);
mkdirSync(`${dist}/static/fonts`, { recursive: true });
const fontFiles = {
  '@fontsource/inter': ['inter-latin-400-normal', 'inter-latin-500-normal', 'inter-latin-600-normal'],
  '@fontsource/space-grotesk': ['space-grotesk-latin-500-normal', 'space-grotesk-latin-600-normal'],
  '@fontsource/jetbrains-mono': ['jetbrains-mono-latin-400-normal', 'jetbrains-mono-latin-500-normal'],
};
for (const [pkg, files] of Object.entries(fontFiles)) {
  const dir = dirname(require.resolve(`${pkg}/package.json`));
  for (const f of files) cpSync(`${dir}/files/${f}.woff2`, `${dist}/static/fonts/${f}.woff2`);
}
for (const f of readdirSync(`${root}fonts`)) if (f.startsWith('OFL-')) cpSync(`${root}fonts/${f}`, `${dist}/static/fonts/${f}`);

// _headers: the same security headers the worker puts on /i/:id and /dashboard, also on
// the raw template files (they are public assets too), generated from the worker's own
// definition so the two cannot drift apart (test/headers.test.ts checks it).
const pages = await build({
  entryPoints: [`${root}../worker/src/pages.ts`],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'neutral',
  logLevel: 'silent',
});
const { PAGE_HEADERS, ALWAYS_HEADERS } = await import(`data:text/javascript;base64,${Buffer.from(pages.outputFiles[0].text).toString('base64')}`);
const block = (path, headers) => `${path}\n${Object.entries(headers).map(([k, v]) => `  ${k}: ${v}`).join('\n')}\n`;
const { 'Content-Type': _ct, ...pageHeaders } = PAGE_HEADERS;
writeFileSync(
  `${dist}/_headers`,
  [
    block('/static/*', { 'Cache-Control': 'public, max-age=300', ...ALWAYS_HEADERS, 'Cross-Origin-Resource-Policy': 'same-origin' }),
    block('/checkout.html', pageHeaders),
    block('/dashboard.html', pageHeaders),
    block('/shop.html', pageHeaders),
    block('/pay.html', pageHeaders),
  ].join('\n'),
);
