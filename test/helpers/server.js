// Start the real server as a child process for HTTP-level tests.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeGridCache } from './grid.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let gridCache = null;

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

/**
 * @param {object} env extra environment
 * @param {{ waitReady?: boolean }} [opts]
 * @returns {Promise<{ base: string, port: number, logs: () => string, stop: () => Promise<number|null>, exited: Promise<number|null> }>}
 */
export async function startServer(env = {}, { waitReady = true } = {}) {
  gridCache ||= writeGridCache();
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mapmatch-data-'));
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: String(port),
      OSM_CACHE: gridCache,
      SIM_ENABLED: '0',
      DB_PATH: path.join(dataDir, 'test.db'),
      GEOFENCE_FILE: path.join(dataDir, 'geofences.json'),
      WEBHOOK_FILE: path.join(dataDir, 'webhooks.json'),
      CONFIDENCE_MODEL: 'handtuned',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const base = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    const code = await exited;
    fs.rmSync(dataDir, { recursive: true, force: true });
    return code;
  };
  if (waitReady) {
    const deadline = Date.now() + 20000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}):\n${out}`);
      try {
        const res = await fetch(`${base}/api/health`);
        if (res.status === 200) break;
      } catch {
        /* not listening yet */
      }
      if (Date.now() > deadline) {
        await stop();
        throw new Error(`server not ready in time:\n${out}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return { base, port, logs: () => out, stop, exited, dataDir };
}
