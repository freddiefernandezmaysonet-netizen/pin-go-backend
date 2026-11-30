import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type Stripe from "stripe";
import type { CapturedEnvelope, ReceivedEvent } from "./receiver.js";
import { assertFreshReplaySignature, assertTestObjects, check, readPrivateJson, writePrivateJson } from "./guards.js";

type Scope = { runId: string; accountId: string };
type StoredEnvelope = Scope & { schemaVersion: 1; event: ReceivedEvent; bodyBase64: string;
  bodySha256: string; signature: string; receivedAt: number };
const hash = (body: Buffer) => createHash("sha256").update(body).digest("hex");

export async function persistVerifiedEnvelope(directory: string, scope: Scope, event: ReceivedEvent, envelope: CapturedEnvelope) {
  check(/^evt_[A-Za-z0-9_]+$/.test(event.id), "CERT_INVALID_CAPTURE_EVENT_ID");
  await writePrivateJson(join(directory, `signed-${event.id}.json`), {
    schemaVersion: 1, runId: scope.runId, accountId: scope.accountId, event, bodyBase64: envelope.body.toString("base64"),
    bodySha256: hash(envelope.body), signature: envelope.signature, receivedAt: envelope.receivedAt,
  } satisfies StoredEnvelope);
}

/** Expired captures remain private audit artifacts, never replay authority. */
export async function restoreFreshEnvelopes(directory: string, scope: Scope, stripe: Stripe, secret: string) {
  const result = new Map<string, CapturedEnvelope>();
  for (const filename of await readdir(directory)) {
    if (!/^signed-evt_[A-Za-z0-9_]+\.json$/.test(filename)) continue;
    const stored = await readPrivateJson<StoredEnvelope>(join(directory, filename));
    check(stored.schemaVersion === 1 && stored.runId === scope.runId && stored.accountId === scope.accountId &&
      filename === `signed-${stored.event.id}.json`, "CERT_CAPTURE_SCOPE_MISMATCH");
    const body = Buffer.from(stored.bodyBase64, "base64");
    check(hash(body) === stored.bodySha256, "CERT_CAPTURE_BODY_CHANGED");
    try { assertFreshReplaySignature(stored.signature); } catch { continue; }
    // Native verification still uses its normal tolerance and exact original
    // signature. No timestamp, signing secret, body or ledger state is replaced.
    let event: Stripe.Event;
    try { event = stripe.webhooks.constructEvent(body, stored.signature, secret); }
    catch { continue; } // A restarted CLI may use another secret; require a new genuine delivery.
    assertTestObjects(event);
    check(event.id === stored.event.id && event.type === stored.event.type && !event.account,
      "CERT_CAPTURE_EVENT_MISMATCH");
    result.set(event.id, { body, signature: stored.signature, receivedAt: stored.receivedAt });
  }
  return result;
}
