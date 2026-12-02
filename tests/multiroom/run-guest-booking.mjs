// Run from the backend lab with Prisma generated and the dashboard lab built.
// PARADOR_TEST_RUNTIME is an absolute npm directory with embedded-postgres and nock@13.
// DASHBOARD_LAB is the dashboard checkout. Python needs playwright and a Chromium binary.
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../../', import.meta.url));
const runtime = resolve(process.env.PARADOR_TEST_RUNTIME);
const dashboard = resolve(process.env.DASHBOARD_LAB);
const require = createRequire(join(runtime, 'package.json'));
const { default: EmbeddedPostgres } = await import(pathToFileURL(require.resolve('embedded-postgres')));
const db = new EmbeddedPostgres({ databaseDir: await mkdtemp(join(tmpdir(), 'parador-browser-')),
  port: 55464, user: 'postgres', password: 'synthetic', persistent: false,
  postgresFlags: ['-h', '127.0.0.1', '-k', ''] });
const name = 'pingo_hotel_room_access_lab_test';
const env = { PATH: process.env.PATH, NODE_ENV: 'test', PARADOR_TEST_RUNTIME: runtime,
  DATABASE_URL: 'postgresql://postgres:synthetic@127.0.0.1:55464/' + name,
  STRIPE_SECRET_KEY: 'sk_test_synthetic', STRIPE_WEBHOOK_SECRET: 'whsec_lab_only',
  RESEND_API_KEY: 're_test_dummy', JWT_SECRET: 'local-test-only', APP_URL: 'http://127.0.0.1:4188' };
const children = [];
async function ready(url) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (children.some(child => child.exitCode !== null)) throw Error('Fixture process exited');
    try { await fetch(url); return; } catch { await wait(250); }
  }
  throw Error('Local fixture startup timed out');
}
await db.initialise();
await db.start();
try {
  await db.createDatabase(name);
  const schema = spawnSync(join(root, 'node_modules/.bin/prisma'), ['db', 'push', '--skip-generate'],
    { cwd: root, env, stdio: 'inherit' });
  assert.equal(schema.status, 0);
  children.push(spawn(process.execPath, ['--import', 'tsx', 'tests/multiroom/local-browser-fixture.mts'],
    { cwd: root, env, stdio: 'inherit' }));
  children.push(spawn(join(dashboard, 'node_modules/.bin/vite'), ['preview', '--host', '127.0.0.1', '--port', '4188', '--strictPort'],
    { cwd: dashboard, stdio: 'inherit' }));
  await Promise.all([ready('http://127.0.0.1:4317'), ready(env.APP_URL)]);
  const browser = spawnSync('python', ['tests/multiroom/guest-booking.browser.py'], { cwd: root, stdio: 'inherit' });
  assert.equal(browser.status, 0);
} finally {
  for (const child of children) child.kill();
  await db.stop();
}
