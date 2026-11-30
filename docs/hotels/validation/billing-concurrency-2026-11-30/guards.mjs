import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, rename } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const BASE = 'ae6fd907b03b7128271d217c325da71c23596d69';
export const CORRECTED_COMMIT = '3a34e70e36373427654299cb48f05e9cea2bc135';
export const REFERENCE_HARNESS = '53352c2e3b6c5b43cc957d168b2adcb8b67ba4c4';
export const SERVICE = 'src/services/hotel-commercial-stripe.service.ts';
export const DATABASE = 'pingo_hotel_billing_concurrency_002';
export const ACCOUNT = 'acct_1UhXziRVjquDKbe3';
export const EVENT_TYPES = [
  'checkout.session.completed', 'invoice.paid',
  'customer.subscription.created', 'customer.subscription.updated',
];
export class ValidationError extends Error {
  constructor(code) { super(code); this.name = 'ValidationError'; this.code = code; }
}
export function check(condition, code) { if (!condition) throw new ValidationError(code); }
export const json = value => JSON.parse(JSON.stringify(value));
export const sha256 = value => createHash('sha256').update(value).digest('hex');
export function safeError(error) {
  const field = value => typeof value === 'string' && /^[A-Za-z0-9_]{1,100}$/.test(value) &&
    !/^(?:(?:sk|rk|rkcs|pk)_(?:test|live)_|whsec_)/.test(value) ? value : 'UNSPECIFIED';
  return { name: field(error?.name), code: field(error?.code), type: field(error?.type),
    status: Number.isInteger(error?.status) ? error.status : null };
}
export function environment(env) {
  check(env.NODE_ENV !== 'production' && env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'UNSAFE_PROCESS_MODE');
  check(!env.STRIPE_ACCOUNT && !env.STRIPE_CONNECT_WEBHOOK_SECRET && !env.STRIPE_API_KEY, 'UNEXPECTED_STRIPE_CONTEXT');
  check(env.HOTEL_COMMERCIAL_SANDBOX_ACCOUNT_ID === ACCOUNT, 'EXPLICIT_APPROVED_SANDBOX_REQUIRED');
  check(env.HOTEL_COMMERCIAL_STRIPE_MODE !== 'live', 'LIVE_MODE_FORBIDDEN');
  const key = (env.STRIPE_SECRET_KEY ?? '').trim();
  check(/^(?:sk|rk|rkcs)_test_[A-Za-z0-9_]+$/.test(key), 'TEST_KEY_REQUIRED');
  check(/^whsec_[A-Za-z0-9_]+$/.test(env.STRIPE_WEBHOOK_SECRET ?? ''), 'NATIVE_LISTENER_SECRET_REQUIRED');
  const productRoot = env.HOTEL_CONCURRENCY_PRODUCT_ROOT ?? '';
  const runDir = env.HOTEL_CONCURRENCY_RUN_DIR ?? '';
  const sourceState = env.HOTEL_CONCURRENCY_SOURCE_STATE ?? '';
  check([productRoot, runDir, sourceState].every(path => isAbsolute(path) && path !== '/'), 'ABSOLUTE_SCOPE_PATHS_REQUIRED');
  check(resolve(runDir) !== dirname(resolve(sourceState)), 'SOURCE_EVIDENCE_DIRECTORY_MUST_REMAIN_UNCHANGED');
  const expectedService = env.HOTEL_CONCURRENCY_SERVICE_SHA256 ?? '';
  check(/^[a-f0-9]{64}$/.test(expectedService), 'EXPLICIT_REVIEWED_SERVICE_HASH_REQUIRED');
  const databaseUrl = env.HOTEL_CONCURRENCY_DATABASE_URL ?? '';
  let url; try { url = new URL(databaseUrl); } catch { throw new ValidationError('EXPLICIT_LOCAL_CLONE_REQUIRED'); }
  check(['postgres:', 'postgresql:'].includes(url.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    url.pathname === `/${DATABASE}` && !url.hash && env.DATABASE_URL === databaseUrl, 'EXPLICIT_LOCAL_CLONE_REQUIRED');
  for (const [name, value] of url.searchParams) check((name === 'schema' && value === 'public') ||
    (['connection_limit', 'pool_timeout'].includes(name) && /^\d+$/.test(value)), 'DATABASE_OVERRIDE_FORBIDDEN');
  const port = Number(env.HOTEL_CONCURRENCY_PORT ?? '4244');
  check(Number.isInteger(port) && port >= 1024 && port <= 65535, 'INVALID_LISTENER_PORT');
  const proxy = env.HTTPS_PROXY || env.https_proxy || null;
  if (proxy) { let parsed; try { parsed = new URL(proxy); } catch { throw new ValidationError('INVALID_PROXY'); }
    check(['https:', 'http:'].includes(parsed.protocol) && parsed.hostname, 'INVALID_PROXY'); }
  return { key, secret: env.STRIPE_WEBHOOK_SECRET, productRoot, runDir, sourceState, expectedService, databaseUrl, port, proxy };
}
export async function privateDirectory(path, create = false) {
  if (create) await mkdir(path, { mode: 0o700 }); // An existing run is not silently resumed.
  const stat = await lstat(path);
  check(stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0 &&
    (typeof process.getuid !== 'function' || stat.uid === process.getuid()), 'PRIVATE_DIRECTORY_REQUIRED');
}
export async function claimRunDirectory(path) {
  try { await privateDirectory(path, true); }
  catch (error) { if (error?.code !== 'EEXIST') throw error; await privateDirectory(path); }
  const file = await open(join(path, '.runner-claim'), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(new Date().toISOString() + '\n'); await file.sync(); } finally { await file.close(); }
}
export async function readPrivate(path) {
  await privateDirectory(dirname(path));
  const stat = await lstat(path);
  check(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0 &&
    (typeof process.getuid !== 'function' || stat.uid === process.getuid()), 'PRIVATE_SOURCE_FILE_REQUIRED');
  const bytes = await readFile(path);
  return { value: JSON.parse(bytes.toString()), hash: sha256(bytes) };
}
export async function writePrivate(path, value) {
  await privateDirectory(dirname(path));
  const temp = join(dirname(path), `.write-${randomUUID()}.json`);
  const file = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(JSON.stringify(value, null, 2) + '\n'); await file.sync(); } finally { await file.close(); }
  await rename(temp, path);
}
const exec = promisify(execFile);
export async function sourcePins(root, expectedService, runnerDirectory) {
  const options = { cwd: root, maxBuffer: 16 * 1024 * 1024 };
  const [base, changed, untracked, head] = await Promise.all([
    exec('git', ['ls-tree', '-r', '--name-only', BASE], options),
    exec('git', ['diff', '--name-only', BASE, '--'], options),
    exec('git', ['ls-files', '--others', '--exclude-standard', '--', 'src', 'prisma'], options),
    exec('git', ['rev-parse', 'HEAD'], options),
  ]);
  const protectedPaths = new Set(base.stdout.trim().split('\n'));
  check(head.stdout.trim() === CORRECTED_COMMIT, 'CORRECTED_COMMIT_MISMATCH');
  check(!changed.stdout.trim().split('\n').some(path => path && path !== SERVICE &&
    (protectedPaths.has(path) || path.startsWith('src/') || path.startsWith('prisma/'))), 'UNREVIEWED_PRODUCT_CHANGE');
  check(!untracked.stdout.trim(), 'UNTRACKED_PRODUCT_SOURCE');
  const serviceSha256 = sha256(await readFile(join(root, SERVICE)));
  check(serviceSha256 === expectedService, 'CORRECTED_SERVICE_HASH_MISMATCH');
  const harness = {};
  for (const name of ['guards.mjs', 'receiver.mjs', 'run.mjs']) harness[name] = sha256(await readFile(join(runnerDirectory, name)));
  return { baseProductCommit: BASE, productHead: head.stdout.trim(), correctedService: SERVICE, serviceSha256,
    referenceHarnessCommit: REFERENCE_HARNESS, harness, harnessSha256: sha256(JSON.stringify(harness)) };
}
const MUST_HAVE_MODE = new Set(['event', 'customer', 'checkout.session', 'subscription', 'invoice', 'payment_intent', 'charge', 'price', 'product']);
export function testObjects(value) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) { value.forEach(testObjects); return; }
  if ('livemode' in value || MUST_HAVE_MODE.has(value.object)) check(value.livemode === false, 'NON_TEST_PROVIDER_OBJECT');
  for (const [key, child] of Object.entries(value)) if (key !== 'metadata' && key !== 'lastResponse') testObjects(child);
}
export function readonlyTransport(original, rejected) {
  return (...args) => {
    const [host, , , method, headers, , protocol] = args;
    const connected = Object.keys(headers ?? {}).some(name => name.toLowerCase() === 'stripe-account');
    if (host !== 'api.stripe.com' || protocol !== 'https' || method !== 'GET' || connected) {
      rejected(); throw new ValidationError('NON_READONLY_STRIPE_REQUEST_FORBIDDEN');
    }
    return original(...args);
  };
}
export function validateSourceState(state) {
  check(state?.schemaVersion === 1 && state.frozenProductCommit === BASE && state.accountId === ACCOUNT &&
    state.organizationId === `hotel-sandbox-${state.runId}` && state.checks?.signedPaidWebhooks && state.checks?.providerObjects &&
    state.checkout?.sessionId && state.checkout?.attemptId && state.evidence?.initialAmountMinor === 700 &&
    state.evidence?.recurringAmountMinor === 600 && state.evidence?.livemode === false, 'PAID_RUN001_SOURCE_REQUIRED');
  check(Array.isArray(state.verifiedEvents) && state.verifiedEvents.length === 4 &&
    new Set(state.verifiedEvents.map(row => row.id)).size === 4 &&
    new Set(state.verifiedEvents.map(row => row.type)).size === 4 &&
    state.verifiedEvents.every(row => /^evt_[A-Za-z0-9_]+$/.test(row.id) && EVENT_TYPES.includes(row.type)), 'EXACT_FOUR_SOURCE_EVENTS_REQUIRED');
}
