import { decryptAccessCode, hashAccessCode } from "./access-code-crypto.service";
import type { PrismaClient, AccessStatus } from "@prisma/client";

/** Desired guest access follows both boundaries of the approved reservation. */
export function guestAccessWindow(
  current: { startsAt: Date; endsAt: Date },
  reservation: { checkIn: Date; checkOut: Date },
) {
  return {
    startsAt: reservation.checkIn,
    endsAt: reservation.checkOut,
    changed:
      current.startsAt.getTime() !== reservation.checkIn.getTime() ||
      current.endsAt.getTime() !== reservation.checkOut.getTime(),
  };
}

export function guestAccessNeedsSync(
  current: { startsAt: Date; endsAt: Date; lastError?: string | null },
  reservation: { checkIn: Date; checkOut: Date },
  errorPrefix: string,
) {
  return guestAccessWindow(current, reservation).changed ||
    current.lastError?.startsWith(`${errorPrefix}:`) === true;
}

/** Persist intent before I/O, but acknowledge the new window only after success.
 * A crash after provider success is safe to retry with the same desired period.
 * The caller must leave reservation reconciliation snapshots untouched on failure.
 */
export async function synchronizeGuestAccessWindow(input: {
  next: { startsAt: Date; endsAt: Date };
  errorPrefix: string;
  synchronize?: (() => Promise<unknown>) | undefined;
  persist: (data: { startsAt?: Date; endsAt?: Date; lastError: string | null }) => Promise<unknown>;
}) {
  if (input.synchronize) {
    await input.persist({ lastError: `${input.errorPrefix}: PENDING` });
    try {
      await input.synchronize();
    } catch (error) {
      // Keep the durable pending marker even if recording the failure also fails.
      await input.persist({ lastError: `${input.errorPrefix}: FAILED` }).catch(() => {});
      throw error;
    }
  }
  await input.persist({
    startsAt: input.next.startsAt,
    endsAt: input.next.endsAt,
    lastError: null,
  });
}

/** The passcode change endpoint returns numeric errcode=0 on acceptance.
 * A transport-level response without that result is not a confirmed change.
 */
export function assertConfirmedPasscodeChange(response: unknown) {
  if (!response || typeof response !== "object" || (response as { errcode?: unknown }).errcode !== 0) {
    throw new Error("PASSCODE_RESYNC_ACK_UNCONFIRMED");
  }
}


type StoredPasscodeWindow = {
  id: string; accessCodeHash: string; accessCodeEnc: string | null;
  lockId: number; method: string; keyboardPwdId: string | null;
  startDate: bigint; endDate: bigint; expiresAt: Date;
};

/** A legacy writer may have updated the grant but left its original encrypted
 * code untouched. Only a still-valid, exact existing binding is eligible for
 * an exact provider readback; never infer one from database dates. */
export function staleProgrammedGuestCodeWindow(input: {
  grant: { startsAt: Date; endsAt: Date; status: AccessStatus; ttlockKeyboardPwdId: number | null;
    desiredStartsAt: Date | null; desiredEndsAt: Date | null };
  code: StoredPasscodeWindow | null; ttlockLockId: number | null;
  next: { startsAt: Date; endsAt: Date }; now: Date;
}) {
  const { grant, code, ttlockLockId, next, now } = input;
  if (grant.status !== "ACTIVE" || !code || !ttlockLockId || !grant.ttlockKeyboardPwdId ||
      +grant.startsAt !== +next.startsAt || +grant.endsAt !== +next.endsAt ||
      next.endsAt <= now || next.endsAt <= next.startsAt ||
      code.lockId !== ttlockLockId || code.method !== "period" ||
      code.keyboardPwdId !== String(grant.ttlockKeyboardPwdId) || !code.accessCodeEnc ||
      code.endDate <= code.startDate || code.endDate !== BigInt(+code.expiresAt) || code.expiresAt <= now ||
      (code.startDate === BigInt(+next.startsAt) && code.endDate === BigInt(+next.endsAt))) return null;
  // Old marks, new marks or absent marks are expected from the legacy writers.
  // A third, conflicting desired window is not a recovery candidate.
  const desiredAbsent = !grant.desiredStartsAt && !grant.desiredEndsAt;
  const desiredOld = !!grant.desiredStartsAt && !!grant.desiredEndsAt &&
    BigInt(+grant.desiredStartsAt) === code.startDate && BigInt(+grant.desiredEndsAt) === code.endDate;
  const desiredNew = !!grant.desiredStartsAt && !!grant.desiredEndsAt &&
    +grant.desiredStartsAt === +next.startsAt && +grant.desiredEndsAt === +next.endsAt;
  if (!desiredAbsent && !desiredOld && !desiredNew) return null;
  try {
    const plaintext = decryptAccessCode(code.accessCodeEnc);
    if (!/^\d{4,9}$/.test(plaintext) || hashAccessCode(plaintext) !== code.accessCodeHash) return null;
  } catch { return null; }
  return code;
}

/** Verify the actual provider record, not merely the local grant or a
 * transport success. Reject absent, duplicate, different or ambiguous codes. */
export function assertConfirmedLegacyCodeWindow(input: {
  code: StoredPasscodeWindow; next: { startsAt: Date; endsAt: Date };
  inventory: ReadonlyArray<{ keyboardPwdId: number; keyboardPwd: string; keyboardPwdType: number;
    startDate: number; endDate: number; status: number | null }>;
}) {
  const { code, next, inventory } = input;
  const found = inventory.filter(row => String(row.keyboardPwdId) === code.keyboardPwdId);
  const row = found[0];
  if (found.length !== 1 || !row || row.keyboardPwdType !== 3 ||
      (row.status !== null && row.status !== 1) ||
      row.startDate !== +next.startsAt || row.endDate !== +next.endsAt ||
      !/^\d{4,9}$/.test(row.keyboardPwd) || hashAccessCode(row.keyboardPwd) !== code.accessCodeHash) {
    throw new Error("PASSCODE_RESYNC_LEGACY_READBACK_UNCONFIRMED");
  }
}

type ConfirmedPasscodeWindow = {
  reservationId: string;
  accessGrantId: string;
  lockId: string;
  ttlockLockId: number;
  keyboardPwdId: number;
  grantStatus: AccessStatus;
  previous: { startsAt: Date; endsAt: Date };
  previousCode: { id: string; accessCodeHash: string } | null;
  next: { startsAt: Date; endsAt: Date };
  now: Date;
  // Set only after an exact provider inventory readback for a legacy metadata mismatch.
  legacyCodeWindow?: StoredPasscodeWindow;
};

/** Only called after the provider has positively acknowledged or read back
 * this exact period. Keep the access grant and the stored code's validity in
 * one transaction. The ciphertext, identity, and access-release policy do not
 * change. Missing or inconsistent historical code records stay fail-closed.
 */
export async function persistConfirmedGuestPasscodeWindow(
  prisma: PrismaClient, input: ConfirmedPasscodeWindow,
) {
  const { reservationId, accessGrantId, lockId, ttlockLockId, keyboardPwdId, grantStatus, previous, previousCode, next, now, legacyCodeWindow } = input;
  if (next.endsAt <= next.startsAt || (grantStatus !== "ACTIVE" && grantStatus !== "PENDING")) {
    throw new Error("PASSCODE_RESYNC_ACK_INVALID_WINDOW");
  }
  return prisma.$transaction(async tx => {
    // Lock and recheck the authoritative reservation so a delayed response
    // cannot acknowledge dates that another revision or cancellation replaced.
    const stay = await tx.$queryRaw<Array<{ id: string; status: string; checkIn: Date; checkOut: Date }>>`
      SELECT id, status::text AS status, "checkIn", "checkOut" FROM "Reservation"
      WHERE id = ${reservationId} FOR UPDATE`;
    const current = stay[0];
    if (!current || current.status !== "ACTIVE" || +current.checkIn !== +next.startsAt || +current.checkOut !== +next.endsAt) {
      throw new Error("PASSCODE_RESYNC_ACK_STALE_RESERVATION");
    }
    const binding = {
      id: accessGrantId, reservationId, lockId,
      type: "GUEST" as const, method: "PASSCODE_TIMEBOUND" as const,
      status: grantStatus, ttlockKeyboardPwdId: keyboardPwdId,
      lock: { is: { ttlockLockId } },
    };
    if (legacyCodeWindow) {
      if (grantStatus !== "ACTIVE" || +previous.startsAt !== +next.startsAt ||
          +previous.endsAt !== +next.endsAt || !previousCode ||
          previousCode.id !== legacyCodeWindow.id || previousCode.accessCodeHash !== legacyCodeWindow.accessCodeHash) {
        throw new Error("PASSCODE_RESYNC_LEGACY_BINDING_INVALID");
      }
      const currentGrant = await tx.accessGrant.findFirst({ where: { ...binding, startsAt: next.startsAt, endsAt: next.endsAt },
        select: { startsAt: true, endsAt: true, desiredStartsAt: true, desiredEndsAt: true, status: true, ttlockKeyboardPwdId: true } });
      if (!currentGrant || !staleProgrammedGuestCodeWindow({ grant: currentGrant, code: legacyCodeWindow, ttlockLockId, next, now })) {
        throw new Error("PASSCODE_RESYNC_LEGACY_BINDING_STALE");
      }
    }
    const applied = await tx.accessGrant.updateMany({
      where: { ...binding, startsAt: previous.startsAt, endsAt: previous.endsAt },
      data: {
        startsAt: next.startsAt, endsAt: next.endsAt,
        desiredStartsAt: next.startsAt, desiredEndsAt: next.endsAt,
        lastAppliedAt: now, lastError: null,
      },
    });
    if (applied.count !== 1) {
      // An equivalent concurrent acknowledgement may already have completed.
      // An unrelated, revoked, or superseded grant must not be changed.
      const identical = await tx.accessGrant.findFirst({
        where: { ...binding, startsAt: next.startsAt, endsAt: next.endsAt,
          desiredStartsAt: next.startsAt, desiredEndsAt: next.endsAt, lastError: null },
        select: { id: true },
      });
      if (identical) return { outcome: "ALREADY_ACKNOWLEDGED" as const, codeUpdated: false };
      throw new Error("PASSCODE_RESYNC_ACK_STALE_GRANT");
    }
    if (!previousCode) return { outcome: "ACKNOWLEDGED" as const, codeUpdated: false };
    const updated = await tx.accessCode.updateMany({
      where: {
        id: previousCode.id, accessCodeHash: previousCode.accessCodeHash,
        accessGrantId, lockId: ttlockLockId, method: "period", keyboardPwdId: String(keyboardPwdId),
        startDate: legacyCodeWindow?.startDate ?? BigInt(+previous.startsAt),
        endDate: legacyCodeWindow?.endDate ?? BigInt(+previous.endsAt),
        expiresAt: { equals: legacyCodeWindow?.expiresAt ?? previous.endsAt, gt: now },
        accessCodeEnc: legacyCodeWindow ? legacyCodeWindow.accessCodeEnc : { not: null },
      },
      data: { startDate: BigInt(+next.startsAt), endDate: BigInt(+next.endsAt), expiresAt: next.endsAt },
    });
    // Never mark a legacy metadata repair acknowledged if the code was
    // replaced while the provider was processing the request.
    if (legacyCodeWindow && updated.count !== 1) {
      throw new Error("PASSCODE_RESYNC_LEGACY_CODE_STALE");
    }
    return { outcome: "ACKNOWLEDGED" as const, codeUpdated: updated.count === 1 };
  });
}
