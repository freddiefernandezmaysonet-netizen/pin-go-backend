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
};

/** Only called after the existing provider change has positively acknowledged
 * this exact period. Keep the access grant and the stored code's validity in
 * one transaction. The ciphertext, identity, and access-release policy do not
 * change. Missing or inconsistent historical code records stay fail-closed.
 */
export async function persistConfirmedGuestPasscodeWindow(
  prisma: PrismaClient, input: ConfirmedPasscodeWindow,
) {
  const { reservationId, accessGrantId, lockId, ttlockLockId, keyboardPwdId, grantStatus, previous, previousCode, next, now } = input;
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
        startDate: BigInt(+previous.startsAt), endDate: BigInt(+previous.endsAt),
        expiresAt: { equals: previous.endsAt, gt: now }, accessCodeEnc: { not: null },
      },
      data: { startDate: BigInt(+next.startsAt), endDate: BigInt(+next.endsAt), expiresAt: next.endsAt },
    });
    return { outcome: "ACKNOWLEDGED" as const, codeUpdated: updated.count === 1 };
  });
}
