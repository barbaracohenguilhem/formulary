import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const buildSiteScript = resolve('scripts/build-site.mjs');
const stageStaticScript = resolve('scripts/stage-static.mjs');

const BASE_HEADERS = [
  '/*',
  "  Content-Security-Policy: default-src 'self'; script-src 'self' 'sha256-oldhash='; style-src 'self'",
  '  X-Content-Type-Options: nosniff',
  '',
  '/assets/*',
  '  Cache-Control: public, max-age=31536000, immutable',
  '',
].join('\n');

test('scripts/build-site.mjs updates index.html, _headers, and dist/_headers without creating vercel.json', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'formulary-build-site-'));
  try {
    const inlineScript = 'window.__BOOT__ = true;';
    const expectedHash = `'sha256-${createHash('sha256').update(inlineScript).digest('base64')}'`;
    const builtHtml = [
      '<!doctype html>',
      '<html>',
      '<head>',
      '  <link rel="stylesheet" href="/assets/index-new123.css">',
      `  <script>${inlineScript}</script>`,
      '</head>',
      '<body>',
      '  <script type="module" src="/assets/index-new123.js"></script>',
      '</body>',
      '</html>',
      '',
    ].join('\n');

    mkdirSync(join(fixture, 'dist/assets'), { recursive: true });
    mkdirSync(join(fixture, 'assets'), { recursive: true });
    mkdirSync(join(fixture, 'public'), { recursive: true });

    writeFileSync(join(fixture, 'dist/index.html'), builtHtml);
    writeFileSync(join(fixture, 'dist/assets/index-new123.js'), 'console.log("new");\n');
    writeFileSync(join(fixture, 'dist/assets/index-new123.css'), 'body{}\n');
    writeFileSync(join(fixture, 'assets/index-stale999.js'), 'console.log("stale");\n');
    writeFileSync(join(fixture, 'assets/index-stale999.css'), 'body{color:red}\n');
    writeFileSync(join(fixture, '_headers'), BASE_HEADERS);
    writeFileSync(join(fixture, 'public/apple-touch-icon.png'), 'apple-icon');
    writeFileSync(join(fixture, 'public/icon-192.png'), 'icon-192');
    writeFileSync(join(fixture, 'public/icon-512.png'), 'icon-512');
    writeFileSync(join(fixture, 'public/manifest.webmanifest'), '{"name":"Formulary"}');

    execFileSync(process.execPath, [buildSiteScript], { cwd: fixture, encoding: 'utf8' });

    assert.equal(readFileSync(join(fixture, 'index.html'), 'utf8'), builtHtml);

    const updatedHeaders = readFileSync(join(fixture, '_headers'), 'utf8');
    const distHeaders = readFileSync(join(fixture, 'dist/_headers'), 'utf8');
    assert.equal(updatedHeaders, distHeaders);
    assert.ok(updatedHeaders.includes(`script-src 'self' ${expectedHash};`));
    assert.ok(!updatedHeaders.includes('sha256-oldhash='));

    assert.equal(existsSync(join(fixture, 'assets/index-new123.js')), true);
    assert.equal(existsSync(join(fixture, 'assets/index-new123.css')), true);
    assert.equal(existsSync(join(fixture, 'assets/index-stale999.js')), false);
    assert.equal(existsSync(join(fixture, 'assets/index-stale999.css')), false);
    assert.equal(readFileSync(join(fixture, 'manifest.webmanifest'), 'utf8'), '{"name":"Formulary"}');
    assert.equal(existsSync(join(fixture, 'vercel.json')), false);

    // Stage the committed static release into a fresh dist/ directory for Cloudflare Pages.
    rmSync(join(fixture, 'dist'), { recursive: true, force: true });
    execFileSync(process.execPath, [stageStaticScript], { cwd: fixture, encoding: 'utf8' });

    assert.equal(readFileSync(join(fixture, 'dist/index.html'), 'utf8'), builtHtml);
    assert.equal(readFileSync(join(fixture, 'dist/_headers'), 'utf8'), updatedHeaders);
    assert.equal(readFileSync(join(fixture, 'dist/assets/index-new123.js'), 'utf8'), 'console.log("new");\n');
    assert.equal(readFileSync(join(fixture, 'dist/assets/index-new123.css'), 'utf8'), 'body{}\n');
    assert.equal(readFileSync(join(fixture, 'dist/apple-touch-icon.png'), 'utf8'), 'apple-icon');
    assert.equal(readFileSync(join(fixture, 'dist/icon-192.png'), 'utf8'), 'icon-192');
    assert.equal(readFileSync(join(fixture, 'dist/icon-512.png'), 'utf8'), 'icon-512');
    assert.equal(readFileSync(join(fixture, 'dist/manifest.webmanifest'), 'utf8'), '{"name":"Formulary"}');
    assert.equal(existsSync(join(fixture, 'vercel.json')), false);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
