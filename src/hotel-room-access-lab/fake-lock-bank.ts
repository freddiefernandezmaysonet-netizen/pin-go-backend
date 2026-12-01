import { createHash } from "node:crypto";

/** A deterministic in-memory device simulator. No SDK, socket, HTTP request,
 * production credential, real card or actual door is involved. */
export type SimulatedLockOperation = Readonly<{
  id: string;
  kind: "ISSUE" | "REVOKE";
  roomId: string;
  assignmentId: string;
  startsAt: string;
  endsAt: string;
  credentialId: string;
}>;

export type SimulatedLockCredential = Readonly<{
  id: string;
  token: string;
  roomId: string;
  assignmentId: string;
  startsAt: string;
  endsAt: string;
}>;

export type SimulatedLockReceipt = Readonly<{
  result: "APPLIED";
  credential?: SimulatedLockCredential;
}>;

export class SimulatedLockUnavailable extends Error {
  readonly code = "SIMULATED_LOCK_OFFLINE";
  constructor() { super("SIMULATED_LOCK_OFFLINE"); }
}

export class FakeLockBank {
  readonly kind = "SIMULATED_ONLY";
  private readonly offline = new Set<string>();
  private readonly credentials = new Map<string, SimulatedLockCredential & { revoked: boolean }>();
  private readonly revokedCredentialIds = new Set<string>();
  private readonly receipts = new Map<string, { fingerprint: string; receipt: SimulatedLockReceipt }>();
  private readonly applied: Array<{ operationId: string; kind: "ISSUE" | "REVOKE"; roomId: string }> = [];

  setOnline(roomId: string, online: boolean): void {
    if (online) this.offline.delete(roomId); else this.offline.add(roomId);
  }

  /** Provider-side receipt lookup for a restarted worker. It never issues a
   * credential or changes device state; an unknown result stays unknown. */
  getReceipt(operationId: string): SimulatedLockReceipt | null {
    return this.receipts.get(operationId)?.receipt ?? null;
  }

  execute(operation: SimulatedLockOperation): SimulatedLockReceipt {
    if (!operation.id || !operation.roomId || !operation.assignmentId ||
        !operation.credentialId?.startsWith("lab-credential-")) {
      throw new Error("SIMULATED_OPERATION_INVALID");
    }
    const fingerprint = JSON.stringify([operation.kind, operation.roomId, operation.assignmentId,
      operation.startsAt, operation.endsAt, operation.credentialId]);
    const existing = this.receipts.get(operation.id);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error("SIMULATED_OPERATION_KEY_REUSED");
      return existing.receipt;
    }
    if (this.offline.has(operation.roomId)) throw new SimulatedLockUnavailable();

    let receipt: SimulatedLockReceipt;
    if (operation.kind === "ISSUE") {
      if (!Number.isFinite(Date.parse(operation.startsAt)) ||
          !(Date.parse(operation.endsAt) > Date.parse(operation.startsAt))) {
        throw new Error("SIMULATED_ISSUE_INVALID");
      }
      // This tombstone contract is a simulator assumption, not an assertion
      // about TTLock or any actual lock/card SDK.
      if (this.revokedCredentialIds.has(operation.credentialId)) {
        throw new Error("SIMULATED_CREDENTIAL_ALREADY_REVOKED");
      }
      const previous = this.credentials.get(operation.credentialId);
      if (previous && (previous.roomId !== operation.roomId ||
          previous.assignmentId !== operation.assignmentId ||
          previous.startsAt !== operation.startsAt || previous.endsAt !== operation.endsAt)) {
        throw new Error("SIMULATED_CREDENTIAL_ID_REUSED");
      }
      const suffix = createHash("sha256").update(operation.credentialId).digest("hex").slice(0, 32);
      const credential = Object.freeze({ id: operation.credentialId,
        token: `lab-token-${suffix}`, roomId: operation.roomId, assignmentId: operation.assignmentId,
        startsAt: operation.startsAt, endsAt: operation.endsAt });
      this.credentials.set(credential.id, { ...credential, revoked: false });
      receipt = Object.freeze({ result: "APPLIED", credential });
    } else {
      const credential = this.credentials.get(operation.credentialId);
      if (credential && (credential.roomId !== operation.roomId || credential.assignmentId !== operation.assignmentId)) {
        throw new Error("SIMULATED_REVOKE_TARGET_MISMATCH");
      }
      this.revokedCredentialIds.add(operation.credentialId);
      if (credential) credential.revoked = true;
      receipt = Object.freeze({ result: "APPLIED" });
    }
    this.receipts.set(operation.id, { fingerprint, receipt });
    this.applied.push({ operationId: operation.id, kind: operation.kind, roomId: operation.roomId });
    return receipt;
  }

  /** This proves only simulated device state, never physical TTLock behavior. */
  accepts(roomId: string, token: string, now: Date): boolean {
    return [...this.credentials.values()].some(credential => credential.roomId === roomId &&
      credential.token === token && !credential.revoked &&
      Date.parse(credential.startsAt) <= +now && +now < Date.parse(credential.endsAt));
  }

  get appliedOperations(): ReadonlyArray<Readonly<{ operationId: string; kind: "ISSUE" | "REVOKE"; roomId: string }>> {
    return this.applied.map(value => Object.freeze({ ...value }));
  }
}
