// Frontend wiring: the landing page and the analytics are one document, the
// removed Navigation page redirects, every module the app imports is served
// with a JavaScript type, and no navigation UI is left behind.

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers/server.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

describe('single-page app', () => {
  let srv;
  before(async () => {
    srv = await startServer();
  });
  after(() => srv.stop());

  test('/ and /dashboard serve the same app shell', async () => {
    const a = await fetch(`${srv.base}/`).then((r) => r.text());
    const b = await fetch(`${srv.base}/dashboard`).then((r) => r.text());
    assert.equal(a, b);
    for (const id of ['landing', 'app', 'view-overview', 'view-live', 'view-simulator', 'view-validation', 'view-system', 'map']) {
      assert.match(a, new RegExp(`id="${id}"`), `missing #${id}`);
    }
  });

  test('the removed Navigation page and old dashboard file redirect', async () => {
    for (const p of ['/navigation', '/navigation.html', '/dashboard.html']) {
      const res = await fetch(`${srv.base}${p}`, { redirect: 'manual' });
      assert.equal(res.status, 301, p);
      assert.equal(res.headers.get('location'), '/dashboard');
    }
  });

  test('every ES module the app imports is served as JavaScript', async () => {
    const seen = new Set();
    const queue = ['/js/main.js'];
    while (queue.length) {
      const url = queue.shift();
      if (seen.has(url)) continue;
      seen.add(url);
      const res = await fetch(`${srv.base}${url}`);
      assert.equal(res.status, 200, url);
      assert.match(res.headers.get('content-type'), /javascript/, url);
      const src = await res.text();
      for (const m of src.matchAll(/(?:import|from)\s+'(\.\/[\w-]+\.js)'/g)) queue.push(`/js/${m[1].slice(2)}`);
    }
    for (const f of ['/js/app.js', '/js/map.js', '/js/charts.js', '/js/overview.js', '/js/simulator.js', '/js/validation.js', '/js/system.js', '/js/landing.js']) {
      assert.ok(seen.has(f), `${f} not reachable from main.js`);
    }
  });

  test('fonts and styles are self-hosted', async () => {
    for (const f of ['/css/base.css', '/css/app.css', '/fonts/inter-var-latin.woff2', '/fonts/jetbrains-mono-var-latin.woff2']) {
      const res = await fetch(`${srv.base}${f}`);
      assert.equal(res.status, 200, f);
    }
  });
});

test('no navigation or routing UI remains in the frontend', () => {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(html|js|css)$/.test(e.name)) files.push(p);
    }
  };
  walk(PUBLIC);
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(src, /href="\/navigation|turn-by-turn|OSRM|Nominatim|maplibre/i, path.relative(PUBLIC, f));
  }
  assert.ok(!fs.existsSync(path.join(PUBLIC, 'navigation.html')));
});

test('sparklines never grow while their view is hidden', async () => {
  // Regression: a hidden canvas (CSS size 0) used to fall back to its pixel
  // size and double on every update, until phones killed the tab.
  globalThis.window ||= { devicePixelRatio: 2 };
  globalThis.matchMedia ||= () => ({ matches: false, addEventListener() {}, addListener() {} });
  const { drawSparkline } = await import('../public/js/ui.js');
  let drawn = 0;
  const ctx = new Proxy({}, { get: (_, k) => (k === 'createLinearGradient' ? () => ({ addColorStop() {} }) : () => {}), set: () => true });
  const hidden = { clientWidth: 0, clientHeight: 0, width: 300, height: 60, getContext: () => (drawn++, ctx) };
  for (let i = 0; i < 20; i++) drawSparkline(hidden, [0.2, 0.5, 0.9], '#00e5ff', { min: 0, max: 1 });
  assert.equal(hidden.width, 300);
  assert.equal(hidden.height, 60);
  assert.equal(drawn, 0);

  const shown = { clientWidth: 120, clientHeight: 24, width: 300, height: 150, getContext: () => (drawn++, ctx) };
  for (let i = 0; i < 20; i++) drawSparkline(shown, [0.2, 0.5, 0.9], '#00e5ff', { min: 0, max: 1 });
  assert.equal(shown.width, 240, 'CSS width x devicePixelRatio, stable');
  assert.equal(shown.height, 48);
});
