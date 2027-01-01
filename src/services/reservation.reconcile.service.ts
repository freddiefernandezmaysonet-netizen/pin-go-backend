import { reconcileGuestDeviceSessionCheckout } from "../guest-mobile/guest-mobile-session.service";
import { reconcilePropertyCleanerAccess } from "./cleaner-access-property-reconcile.service";
import { readCleanerAccessWindow } from "./cleaner-access-window.service";
import {
  PrismaClient,
  AccessStatus,
  ReservationStatus,
  AccessGrantType,
  NfcAssignmentStatus,
  NfcAssignmentRole,
  StaffAccessMethod,
  StaffAssignmentStatus,
} from "@prisma/client";

import { deactivateGrant } from "../services/ttlock/ttlock.brain";
import { ttlockChangeCardPeriod } from "../ttlock/ttlock.card";
import { log } from "../utils/log";
import { renewCleaningConfirmation } from "./cleaning-reconfirmation-renewal.service";
import {
  dispatchPendingCleaningConfirmationForReservation,
} from "./cleaning-confirmation-dispatch.service";
import { selectNextStaffForProperty } from "./staff-selection.service";
import { guestAccessWindow, guestAccessNeedsSync, synchronizeGuestAccessWindow, assertConfirmedPasscodeChange, persistConfirmedGuestPasscodeWindow } from "./reservation-guest-access-window";
import { isHistoricalDemoWithoutCleanerAccess, planCleaningWindow } from "./reservation-cleaning-window";

type ChangePlan = {
  reservationId: string;
  reason: "CANCELLED" | "DATES_CHANGED" | "NOOP";
  grantsNeedUpdate: boolean;
  nfcNeedReschedule: boolean;
  hardwareNeedSync: boolean;
};

const prisma = new PrismaClient();

export async function reconcileReservation(reservationId: string) {
  const reservation = await prisma.reservation.findUnique({
    where: { id: reservationId },
    include: {
      accessGrants: { include: { secureAccessCode: { select: { id: true, accessCodeHash: true } } } },
      NfcAssignment: { include: { NfcCard: true } },
      property: { include: { locks: true } },
    },
  });

  if (!reservation) return;

  const grants = reservation.accessGrants;

  // --------------------------------------------------
  // CANCELLED → revoke everything immediately
  // --------------------------------------------------
  if (reservation.status === ReservationStatus.CANCELLED) {
    for (const grant of grants) {
      if (
        grant.status === AccessStatus.ACTIVE ||
        grant.status === AccessStatus.PENDING
      ) {
        try {
          await deactivateGrant(grant.id);

          await prisma.accessGrant.update({
            where: { id: grant.id },
            data: {
              status: AccessStatus.REVOKED,
              revokedReason: "CANCELLED_BY_PMS",
              lastError: null,
            },
          });
        } catch (e: any) {
          const revokeError =
            `CANCELLED_REVOKE_FAILED: ${String(e?.message ?? e)}`;

          console.error("TTLock revoke failed", {
            reservationId: reservation.id,
            accessGrantId: grant.id,
            error: e?.message ?? e,
          });

          await prisma.accessGrant
            .update({
              where: { id: grant.id },
              data: {
                lastError: revokeError,
              },
            })
            .catch(() => {});
        }
      }
    }

    // CANCELLED → close scheduled NFC and revoke programmed NFC immediately.
    for (const a of reservation.NfcAssignment ?? []) {
      if (a.status === NfcAssignmentStatus.SCHEDULED) {
        await prisma.nfcAssignment.update({
          where: { id: a.id },
          data: {
            status: NfcAssignmentStatus.ENDED,
            lastError: null,
          },
        });

        continue;
      }

      if (
        a.status !== NfcAssignmentStatus.ACTIVE &&
        a.status !== NfcAssignmentStatus.PROVISIONING
      ) {
        continue;
      }

      try {
        const lock = reservation.property?.locks?.find(
          (l: any) => l.isActive && l.ttlockLockId
        );

        const ttlockLockId = lock?.ttlockLockId
          ? Number(lock.ttlockLockId)
          : null;

        if (ttlockLockId && a.NfcCard?.ttlockCardId) {
          const nowMs = Date.now();

          await ttlockChangeCardPeriod({
            lockId: ttlockLockId,
            cardId: Number(a.NfcCard.ttlockCardId),
            startDate: nowMs - 60_000,
            endDate: nowMs - 30_000,
            changeType: 2,
          });
        }

        await prisma.nfcAssignment.update({
          where: { id: a.id },
          data: {
            status: NfcAssignmentStatus.ENDED,
            lastError: null,
          },
        });
      } catch (e: any) {
        await prisma.nfcAssignment
          .update({
            where: { id: a.id },
            data: {
              lastError:
                `CANCELLED_REVOKE_FAILED: ${String(e?.message ?? e)}`,
            },
          })
          .catch(() => {});
      }
    }

    // opcional enterprise: marca reconciled
    await prisma.reservation.update({
      where: { id: reservation.id },
      data: { lastReconciledAt: new Date() },
    });

    return;
  }

  // --------------------------------------------------
  // ACTIVE → compute plan (diff → apply)
  // --------------------------------------------------
  await reconcilePropertyCleanerAccess(prisma, reservation.propertyId, undefined, reservation.id);

  const desiredStart = reservation.checkIn;
  const desiredEnd = reservation.checkOut;
  // ✅ Snapshot-based change detection (enterprise v1)
  const prevIn = reservation.lastReconciledCheckIn;
  const prevOut = reservation.lastReconciledCheckOut;

const snapshotMissing = !prevIn || !prevOut;

const reservationDatesChanged =
  !!prevIn &&
  !!prevOut &&
  (prevIn.getTime() !== desiredStart.getTime() ||
    prevOut.getTime() !== desiredEnd.getTime());

  if (reservationDatesChanged && prevOut && +prevOut !== +desiredEnd) {
    // Session continuity is independent of programming a physical PIN. The
    // existing RELEASED/access-code checks remain authoritative.
    await reconcileGuestDeviceSessionCheckout(prisma, { reservationId: reservation.id,
      previousCheckout: prevOut, nextCheckout: desiredEnd });
  }

  const reconcileCleanerWindow = reservation.property.cleaningNfcEnabled &&
    !isHistoricalDemoWithoutCleanerAccess({
      propertyId: reservation.propertyId, source: reservation.source,
      checkOut: desiredEnd, assignments: reservation.NfcAssignment ?? [], now: new Date(),
    });
  let cleanerWindow: Awaited<ReturnType<typeof readCleanerAccessWindow>> | null = null;
  if (reconcileCleanerWindow) {
    try {
      cleanerWindow = await readCleanerAccessWindow(prisma, reservation);
    } catch (error) {
      // Database/network failures provide no evidence for changing physical access.
      if (!(error instanceof Error) || !error.message.startsWith("CLEANER_ACCESS_")) throw error;
      // An empty window is never an instruction to keep an older, wider grant.
      // Provider failure leaves its persisted state intact for operator recovery.
      for (const a of reservation.NfcAssignment ?? []) {
        if (a.role !== NfcAssignmentRole.CLEANING ||
            a.status === NfcAssignmentStatus.ENDED || a.status === NfcAssignmentStatus.FAILED) continue;
        if (a.status === NfcAssignmentStatus.PROVISIONING) throw new Error("CLEANER_ACCESS_SYNC_IN_PROGRESS");
        if (a.status === NfcAssignmentStatus.ACTIVE) {
          const lock = reservation.property.locks.find(l => l.isActive && l.ttlockLockId);
          if (!lock?.ttlockLockId || !a.NfcCard?.ttlockCardId) throw new Error("CLEANER_ACCESS_HARDWARE_TARGET_MISSING");
          const now = Date.now();
          await ttlockChangeCardPeriod({ lockId: Number(lock.ttlockLockId), cardId: Number(a.NfcCard.ttlockCardId),
            startDate: now - 60_000, endDate: now - 30_000, changeType: 2 });
        }
        await prisma.nfcAssignment.update({ where: { id: a.id }, data: {
          status: NfcAssignmentStatus.ENDED,
          lastError: error instanceof Error ? error.message : "CLEANER_ACCESS_WINDOW_INVALID",
        } });
      }
      throw error;
    }
  }

  const cleaningWindow = planCleaningWindow({
    checkOut: desiredEnd, previousCheckOut: prevOut,
    enabled: reconcileCleanerWindow,
    accessWindow: cleanerWindow, assignments: reservation.NfcAssignment ?? [],
  });
  const cleaningReconfirmationNeeded = cleaningWindow.requiresReconfirmation;

  const previousCleaningConfirmation = cleaningReconfirmationNeeded
    ? await prisma.cleaningConfirmation.findFirst({
        where: {
          reservationId: reservation.id,
          status: {
            in: ["PENDING", "CONFIRMED"],
          },
        },
        orderBy: {
          updatedAt: "desc",
        },
      })
    : null;
  
  const guestGrants = grants.filter(
    (g) => g.type === AccessGrantType.GUEST && g.status !== AccessStatus.REVOKED
  );

  const grantsNeedUpdate = guestGrants.some(
    (g) => guestAccessNeedsSync(g, reservation, "PASSCODE_RESYNC_FAILED")
  );

  const nfcAssignments = reservation.NfcAssignment ?? [];

  const nfcNeedReschedule = nfcAssignments.some((a) => {
    if (
      a.status === NfcAssignmentStatus.FAILED ||
      a.status === NfcAssignmentStatus.ENDED
    )
      return false;

    if (a.role === NfcAssignmentRole.GUEST) {
      return guestAccessNeedsSync(a, reservation, "TTLOCK_CHANGE_PERIOD_FAILED");
    }
    return a.role === NfcAssignmentRole.CLEANING &&
      (cleaningReconfirmationNeeded || cleaningWindow.requiresAccessReschedule);
  });

  const now = Date.now();
  const lastHw = reservation.lastHardwareSyncAt
    ? reservation.lastHardwareSyncAt.getTime()
    : 0;

  const hardwareDebounceMs = 10_000;
  const hardwareNeedSync =
    nfcNeedReschedule && now - lastHw > hardwareDebounceMs;

  const plan: ChangePlan = {
    reservationId: reservation.id,
    reason:
  reservationDatesChanged || grantsNeedUpdate || nfcNeedReschedule || cleaningReconfirmationNeeded
    ? "DATES_CHANGED"
    : "NOOP",
    grantsNeedUpdate,
    nfcNeedReschedule,
    hardwareNeedSync,
  };

  log("reconcile.plan", plan);
  
  console.log("[reconcile][plan]", plan);
  
if (snapshotMissing && !grantsNeedUpdate && !nfcNeedReschedule && !cleaningReconfirmationNeeded) {
  await prisma.reservation.update({
    where: { id: reservation.id },
    data: {
      lastReconciledAt: new Date(),
      lastReconciledCheckIn: desiredStart,
      lastReconciledCheckOut: desiredEnd,
    },
  });

  return;
}

  if (plan.reason === "NOOP") {
  await prisma.reservation.update({
    where: { id: reservation.id },
    data: {
      lastReconciledAt: new Date(),
      lastReconciledCheckIn: desiredStart,
      lastReconciledCheckOut: desiredEnd,
    },
  });
  return;
}
  // 1) Program existing guest passcodes before acknowledging their new window.
  if (plan.grantsNeedUpdate || reservationDatesChanged) {
    for (const g of guestGrants) {
      const changed = guestAccessNeedsSync(g, reservation, "PASSCODE_RESYNC_FAILED");

      if (!changed) continue;

const passcodeLock = reservation.property?.locks?.find(
  (l: any) => l.id === g.lockId && l.ttlockLockId
);

const passcodeTtlockLockId = passcodeLock?.ttlockLockId
  ? Number(passcodeLock.ttlockLockId)
  : null;
console.log("[reconcile][passcode]", {
  reservationId: reservation.id,
  grantId: g.id,
  method: g.method,
  ttlockKeyboardPwdId: g.ttlockKeyboardPwdId,
  passcodeTtlockLockId,
  desiredStart: desiredStart.toISOString(),
  desiredEnd: desiredEnd.toISOString(),
});

const needsPasscodeSync = g.method === "PASSCODE_TIMEBOUND" &&
  (g.status === AccessStatus.ACTIVE || !!g.ttlockKeyboardPwdId ||
    g.lastError?.startsWith("PASSCODE_RESYNC_FAILED:") === true);
await synchronizeGuestAccessWindow({
  next: guestAccessWindow(g, reservation),
  errorPrefix: "PASSCODE_RESYNC_FAILED",
  persist: async (data) => {
    if (needsPasscodeSync && (g.status === AccessStatus.ACTIVE || g.status === AccessStatus.PENDING) && data.startsAt && data.endsAt) {
      if (!g.ttlockKeyboardPwdId || !passcodeTtlockLockId) throw new Error("PASSCODE_RESYNC_TARGET_MISSING");
      return persistConfirmedGuestPasscodeWindow(prisma, {
        reservationId: reservation.id, accessGrantId: g.id, lockId: g.lockId,
        ttlockLockId: passcodeTtlockLockId, keyboardPwdId: g.ttlockKeyboardPwdId,
        grantStatus: g.status, previous: { startsAt: g.startsAt, endsAt: g.endsAt },
        previousCode: g.secureAccessCode,
        next: { startsAt: data.startsAt, endsAt: data.endsAt }, now: new Date(),
      });
    }
    return prisma.accessGrant.update({ where: { id: g.id }, data });
  },
  synchronize: needsPasscodeSync ? async () => {
    if (!g.ttlockKeyboardPwdId || !passcodeTtlockLockId) {
      throw new Error("PASSCODE_RESYNC_TARGET_MISSING");
    }
    if ((g.status === AccessStatus.ACTIVE || g.status === AccessStatus.PENDING) && desiredEnd <= desiredStart) {
      throw new Error("PASSCODE_RESYNC_ACK_INVALID_WINDOW");
    }
   const { ttlockChangePasscode } = await import(
  "../ttlock/ttlock.passcode"
);

const response = await ttlockChangePasscode({
  lockId: passcodeTtlockLockId,
  keyboardPwdId: Number(g.ttlockKeyboardPwdId),
  startDate: desiredStart.getTime(),
  endDate: desiredEnd.getTime(),
});
if (g.status === AccessStatus.ACTIVE || g.status === AccessStatus.PENDING) assertConfirmedPasscodeChange(response);
  } : undefined,
});
    }
  }
    
  // 2) Apply NFC reschedule (DB + TTLock only if debounce passed)
  if (plan.nfcNeedReschedule) {
    const lock = reservation.property?.locks?.find(
      (l: any) => l.isActive && l.ttlockLockId
    );

    const ttlockLockId = lock?.ttlockLockId ? Number(lock.ttlockLockId) : null;

    if (!ttlockLockId) {
      console.log("[reconcile][nfc] no active ttlockLockId; programmed guest access stays pending");
    }

    for (const a of nfcAssignments) {
      if (
        a.status === NfcAssignmentStatus.FAILED ||
        a.status === NfcAssignmentStatus.ENDED
      )
        continue;

if (a.role === NfcAssignmentRole.CLEANING) {
  if (!cleaningReconfirmationNeeded) {
    if (!cleanerWindow || (a.startsAt.getTime() === cleanerWindow.startsAt.getTime() &&
        a.endsAt.getTime() === cleanerWindow.endsAt.getTime())) continue;
    if (a.status === NfcAssignmentStatus.PROVISIONING) throw new Error("CLEANER_ACCESS_SYNC_IN_PROGRESS");
    if (a.status === NfcAssignmentStatus.ACTIVE) {
      if (!ttlockLockId || !a.NfcCard?.ttlockCardId) throw new Error("CLEANER_ACCESS_HARDWARE_TARGET_MISSING");
      await ttlockChangeCardPeriod({ lockId: ttlockLockId, cardId: Number(a.NfcCard.ttlockCardId),
        startDate: cleanerWindow.startsAt.getTime(), endDate: cleanerWindow.endsAt.getTime(), changeType: 2 });
    }
    await prisma.nfcAssignment.update({ where: { id: a.id }, data: {
      startsAt: cleanerWindow.startsAt, endsAt: cleanerWindow.endsAt, lastError: null,
    } });
    await prisma.staffAssignment.updateMany({ where: { reservationId: reservation.id,
      method: StaffAccessMethod.NFC_TIMEBOUND, status: { in: [StaffAssignmentStatus.SCHEDULED, StaffAssignmentStatus.ACTIVE] } },
      data: { startsAt: cleanerWindow.startsAt, endsAt: cleanerWindow.endsAt } });
    continue;
  }
  try {
    if (a.status === NfcAssignmentStatus.PROVISIONING) {
      throw new Error("CLEANING_RECONFIRMATION_PROVISIONING_PENDING");
    }
    if (a.status === NfcAssignmentStatus.ACTIVE) {
      if (!ttlockLockId || !a.NfcCard?.ttlockCardId) {
        throw new Error(
          "Active cleaner NFC cannot be revoked because TTLock identifiers are missing."
        );
      }

      const nowMs = Date.now();

      await ttlockChangeCardPeriod({
        lockId: ttlockLockId,
        cardId: Number(a.NfcCard.ttlockCardId),
        startDate: nowMs - 60_000,
        endDate: nowMs - 30_000,
        changeType: 2,
      });
    }

    await prisma.nfcAssignment.update({
      where: { id: a.id },
      data: {
        status: NfcAssignmentStatus.ENDED,
        lastError: null,
      },
    });

    console.log("[reconcile][cleaning] previous NFC ended for reconfirmation", {
      reservationId: reservation.id,
      nfcAssignmentId: a.id,
    });
  } catch (e: any) {
    await prisma.nfcAssignment.update({
      where: { id: a.id },
      data: {
        lastError: `CLEANING_RECONFIRMATION_REVOKE_FAILED: ${String(
          e?.message ?? e
        )}`,
      },
    });

    throw e;
  }

  continue;
}

      const next = guestAccessWindow(a, reservation);

      if (!guestAccessNeedsSync(a, reservation, "TTLOCK_CHANGE_PERIOD_FAILED")) continue;

      const needsCardSync = a.status === NfcAssignmentStatus.ACTIVE ||
        a.status === NfcAssignmentStatus.PROVISIONING ||
        a.lastError?.startsWith("TTLOCK_CHANGE_PERIOD_FAILED:") === true;
      await synchronizeGuestAccessWindow({
        next,
        errorPrefix: "TTLOCK_CHANGE_PERIOD_FAILED",
        persist: (data) => prisma.nfcAssignment.update({ where: { id: a.id }, data }),
        synchronize: needsCardSync ? async () => {
          if (a.status === NfcAssignmentStatus.PROVISIONING) {
            throw new Error("NFC_RESYNC_PROVISIONING_PENDING");
          }
          if (!plan.hardwareNeedSync) throw new Error("NFC_RESYNC_DEBOUNCED");
          if (!ttlockLockId || !a.NfcCard?.ttlockCardId) {
            throw new Error("NFC_RESYNC_TARGET_MISSING");
          }
          await ttlockChangeCardPeriod({
            lockId: ttlockLockId,
            cardId: Number(a.NfcCard.ttlockCardId),
            startDate: next.startsAt.getTime(),
            endDate: next.endsAt.getTime(),
            changeType: 2,
          });
        } : undefined,
      });
    }

    if (plan.hardwareNeedSync) {
      await prisma.reservation.update({
        where: { id: reservation.id },
        data: { lastHardwareSyncAt: new Date() },
      });
    }
  }

  if (cleaningReconfirmationNeeded) {
    const selectedCleaner = previousCleaningConfirmation
      ? { id: previousCleaningConfirmation.staffMemberId }
      : await selectNextStaffForProperty({
          propertyId: reservation.propertyId,
        });

    if (selectedCleaner) {
      const renewal = await renewCleaningConfirmation(prisma, {
        reservationId: reservation.id,
        propertyId: reservation.propertyId,
        organizationId: reservation.property.organizationId,
        staffMemberId: selectedCleaner.id,
        checkIn: desiredStart,
        checkOut: desiredEnd,
        expectedLastReconciledAt: reservation.lastReconciledAt,
        previousConfirmationId: previousCleaningConfirmation?.id ?? null,
        cleaningStartOffsetMinutes: reservation.property.cleaningStartOffsetMinutes,
        cleaningDurationMinutes: reservation.property.cleaningDurationMinutes,
      });

      try {
        const dispatchResult =
          await dispatchPendingCleaningConfirmationForReservation({
            prisma,
            reservationId: reservation.id,
          });

        console.log("[reconcile][cleaning] reconfirmation prepared", {
          reservationId: reservation.id,
          confirmationId: renewal.confirmationId,
          sent: dispatchResult.sent,
          skipped: dispatchResult.skipped,
          reason: dispatchResult.reason ?? null,
        });
      } catch (e: any) {
        console.error("[reconcile][cleaning] reconfirmation dispatch failed", {
          reservationId: reservation.id,
          confirmationId: renewal.confirmationId,
          error: String(e?.message ?? e),
        });
      }
    } else {
      throw new Error("CLEANING_RENEWAL_CLEANER_NOT_FOUND");
    }
    // Renewal already committed the reconciliation snapshot atomically.
    return;
  }

  // 3) Mark reconciled
  await prisma.reservation.update({
  where: { id: reservation.id },
  data: {
    lastReconciledAt: new Date(),
    lastReconciledCheckIn: desiredStart,
    lastReconciledCheckOut: desiredEnd,
    
    },
  });

}
