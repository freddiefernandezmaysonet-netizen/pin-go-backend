import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";

export const FROZEN_PRODUCT_COMMIT = "ae6fd907b03b7128271d217c325da71c23596d69";
export const CERTIFICATION_DATABASE = "pingo_hotel_sandbox_certification";
export const FORWARDED_EVENTS = [
  "checkout.session.completed", "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed", "checkout.session.expired",
  "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted",
  "invoice.paid", "invoice.payment_failed", "invoice.payment_action_required",
] as const;

export class CertificationError extends Error {
  constructor(readonly code: string) { super(code); this.name = "CertificationError"; }
}
export function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw new CertificationError(code);
}
export function safeError(error: unknown) {
  const value = error as { name?: unknown; code?: unknown; type?: unknown } | null;
  const safe = (text: unknown) => typeof text === "string" && /^[A-Za-z0-9_]{1,100}$/.test(text) &&
    !/^(?:(?:sk|rk|rkcs)_(?:test|live)_|whsec_)/.test(text) ? text : "UNSPECIFIED";
  return { name: safe(value?.name), code: safe(value?.code), type: safe(value?.type) };
}
export function assertFreshReplaySignature(signature: string, now = Date.now()) {
  const timestamp = Number(/(?:^|,)t=(\d+)/.exec(signature)?.[1]);
  const age = now / 1000 - timestamp;
  check(Number.isSafeInteger(timestamp) && age >= -5 && age < 240,
    "CERT_FRESH_SIGNED_DELIVERY_REQUIRED_FOR_REPLAY");
  return timestamp;
}

/** Pure guard: tests pass synthetic values; this function never opens a connection. */
export function validateSandboxEnvironment(env: NodeJS.ProcessEnv) {
  check(env.NODE_ENV !== "production", "CERT_PRODUCTION_PROCESS_FORBIDDEN");
  check(env.NODE_TLS_REJECT_UNAUTHORIZED !== "0", "CERT_TLS_VERIFICATION_REQUIRED");
  check(!env.STRIPE_CONNECT_WEBHOOK_SECRET && !env.STRIPE_ACCOUNT, "CERT_CONNECT_CONTEXT_FORBIDDEN");
  check(env.HOTEL_COMMERCIAL_STRIPE_MODE !== "live", "CERT_LIVE_MODE_FORBIDDEN");
  const key = (env.STRIPE_SECRET_KEY ?? "").trim();
  check(/^(?:sk|rk|rkcs)_test_[A-Za-z0-9_]+$/.test(key), "CERT_TEST_CREDENTIAL_REQUIRED");
  check(/^whsec_[A-Za-z0-9_]+$/.test(env.STRIPE_WEBHOOK_SECRET ?? ""), "CERT_CLI_SIGNING_SECRET_REQUIRED");
  const accountId = env.HOTEL_COMMERCIAL_SANDBOX_ACCOUNT_ID ?? "";
  check(/^acct_[A-Za-z0-9]+$/.test(accountId), "CERT_EXPLICIT_SANDBOX_ACCOUNT_REQUIRED");
  const databaseUrl = env.HOTEL_COMMERCIAL_SANDBOX_DATABASE_URL ?? "";
  let parsed: URL;
  try { parsed = new URL(databaseUrl); } catch { throw new CertificationError("CERT_LOCAL_DATABASE_REQUIRED"); }
  check(["postgres:", "postgresql:"].includes(parsed.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) &&
    parsed.pathname === `/${CERTIFICATION_DATABASE}` && !parsed.hash, "CERT_LOCAL_DATABASE_REQUIRED");
  for (const [name, value] of parsed.searchParams) {
    check((name === "schema" && value === "public") ||
      (["connection_limit", "pool_timeout"].includes(name) && /^\d+$/.test(value)), "CERT_DATABASE_OVERRIDE_FORBIDDEN");
  }
  check(env.DATABASE_URL === databaseUrl, "CERT_DATABASE_URLS_MUST_MATCH");
  const port = Number(env.HOTEL_COMMERCIAL_SANDBOX_PORT ?? "4243");
  check(Number.isInteger(port) && port >= 1024 && port <= 65535, "CERT_INVALID_LOCAL_PORT");
  const runDir = env.HOTEL_COMMERCIAL_SANDBOX_RUN_DIR ?? "";
  check(isAbsolute(runDir) && runDir !== "/", "CERT_PRIVATE_RUN_DIRECTORY_REQUIRED");
  const portalConfigurationId = env.HOTEL_COMMERCIAL_PORTAL_CONFIGURATION_ID ?? "";
  check(/^bpc_[A-Za-z0-9]+$/.test(portalConfigurationId), "CERT_TEST_PORTAL_CONFIGURATION_REQUIRED");
  const proxyUrl = env.HTTPS_PROXY || env.https_proxy || null;
  if (proxyUrl) {
    let proxy: URL;
    try { proxy = new URL(proxyUrl); } catch { throw new CertificationError("CERT_PROXY_URL_INVALID"); }
    check(["http:", "https:"].includes(proxy.protocol) && Boolean(proxy.hostname), "CERT_PROXY_URL_INVALID");
  }
  return { key, accountId, databaseUrl, port, runDir, portalConfigurationId, proxyUrl,
    temporaryClaimableCredential: key.startsWith("rkcs_test_"), appOrigin: `http://127.0.0.1:${port}` };
}

const MUST_HAVE_MODE = new Set([
  "event", "customer", "checkout.session", "subscription", "invoice", "payment_intent",
  "charge", "price", "product", "billing_portal.configuration", "billing_portal.session",
]);
/** Inspect real returned objects, including expanded objects. Never fabricate responses. */
export function assertTestObjects(value: unknown): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) { for (const item of value) assertTestObjects(item); return; }
  const row = value as Record<string, unknown>;
  if ("livemode" in row || MUST_HAVE_MODE.has(String(row.object ?? ""))) {
    check(row.livemode === false, "CERT_LIVE_OR_UNVERIFIABLE_PROVIDER_OBJECT");
  }
  for (const [name, child] of Object.entries(row)) {
    // Metadata is user text, not an expanded Stripe object.
    if (name !== "metadata" && name !== "lastResponse") assertTestObjects(child);
  }
}

const exec = promisify(execFile);
/** Every file tracked in the frozen product tree must remain byte-identical. */
export async function assertFrozenProduct(root: string) {
  const [base, changes, untracked] = await Promise.all([
    exec("git", ["ls-tree", "-r", "--name-only", FROZEN_PRODUCT_COMMIT], { cwd: root }),
    exec("git", ["diff", "--name-only", FROZEN_PRODUCT_COMMIT, "--"], { cwd: root }),
    exec("git", ["ls-files", "--others", "--exclude-standard", "--", "src", "prisma"], { cwd: root }),
  ]);
  const protectedFiles = new Set(base.stdout.trim().split("\n"));
  check(!changes.stdout.trim().split("\n").some(path => path && protectedFiles.has(path)), "CERT_FROZEN_PRODUCT_CHANGED");
  check(!untracked.stdout.trim(), "CERT_UNTRACKED_PRODUCT_SOURCE");
  return FROZEN_PRODUCT_COMMIT;
}

export async function ensurePrivateDirectory(path: string) {
  await mkdir(path, { mode: 0o700 });
  await assertPrivateDirectory(path);
}
export async function assertPrivateDirectory(path: string) {
  const info = await lstat(path);
  check(info.isDirectory() && !info.isSymbolicLink() && (info.mode & 0o077) === 0 &&
    (typeof process.getuid !== "function" || info.uid === process.getuid()), "CERT_RUN_DIRECTORY_NOT_PRIVATE");
}
export async function writePrivateJson(path: string, value: unknown) {
  await assertPrivateDirectory(dirname(path));
  const temp = join(dirname(path), `.write-${randomUUID()}.json`);
  const file = await open(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8"); await file.sync(); }
  finally { await file.close(); }
  await rename(temp, path);
}
export async function readPrivateJson<T>(path: string): Promise<T> {
  await assertPrivateDirectory(dirname(path));
  const info = await lstat(path);
  check(info.isFile() && !info.isSymbolicLink() && (info.mode & 0o077) === 0 &&
    (typeof process.getuid !== "function" || info.uid === process.getuid()), "CERT_STATE_FILE_NOT_PRIVATE");
  return JSON.parse(await readFile(path, "utf8")) as T;
}
