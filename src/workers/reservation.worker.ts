import { materializeDirectPrecheckinIfOwned, runDirectPrecheckinOwner } from "../services/guest-journey-direct-precheckin.service";
import { directPrecheckinScope, directPrecheckinOwnsReservation } from "../services/guest-journey-direct-precheckin-scope";
import { runPrecheckinCanary } from "../services/guest-journey-precheckin-canary.service";
import { GUEST_ARRIVAL_LEAD_MS, GUEST_READY_LEAD_MS } from "../services/guest-arrival-window.js";
import { runHybridFeeCycle } from "../pin-ai/hybrid-fee.service.js";
import { createHybridFeeStripeProvider } from "../pin-ai/hybrid-fee-stripe.provider.js";
import { formatPropertyArrivalLocation } from "../services/property-arrival-location.js";
import { guestAppActivationUrl } from "../channex-messaging/airbnb-access.policy.js";
// src/workers/reservation.worker.ts
import dotenv from "dotenv";
dotenv.config({ path: "./.env", override: true });
import {
  PaymentState,
  ReservationStatus,
  AccessStatus,
  AccessMethod,
  AccessGrantType,
  StaffAssignmentStatus,
  StaffAccessMethod,
  NfcAssignmentRole,
  NfcAssignmentStatus,
  GuestJourneyState,
  GuestAccessReleaseStatus,
} from "@prisma/client";
import { prisma } from "../lib/prisma";
import { isOrgEntitled } from "../services/billing.entitlement";
import { activateGrant, deactivateGrant } from "../services/ttlock/ttlock.brain";
import {
  ACCESS_RECOVERY_OPERATION,
  claimAccessRecoveryAttempt,
  recordAccessRecoveryFailure,
  recordAccessRecoverySuccess,
} from "../services/access-recovery.service";
import { assignNfcCards } from "../services/nfc.service";
import {
  sendGuestPasscodeSms,
} from "../services/messaging.service";
import {
  sendLoggedEmail,
} from "../services/email-delivery.service";
import {
  sendGuestVerificationReminder,
} from "../services/guest-verification-reminder.service";
import {
  sendGuestAccessPasscodeEmail,
} from "../lib/mailer";
import {
  sendPreCheckinEmail,
  sendPreCheckinSms,
} from "../services/preCheckinSms.service";
import { sendCheckoutSms } from "../services/checkoutSms.service";
import { processAirbnbCommunications } from "../channex-messaging/airbnb-access.service.js";
import { processOtaOperationalCommunications } from "../channex-messaging/ota-operational-scan.service.js";
import { resolveGuestLanguage } from "../services/guest-language.service";
import { resolveOrganizationGuestReplyTo } from "../services/organization-guest-email.service";
import { expireNfcAssignments } from "../services/nfc-expire.service";
import { expireGuestNfcAssignments } from "../services/nfc-expire.service";
import { expireCleaningNfcAssignments } from "../services/nfc-expire.service";
import { retryPendingNfcSync } from "../services/nfc-sync.service";
import { ttlockChangeCardPeriod, ttlockListCards } from "../ttlock/ttlock.card";
import { ttlockChangePasscode, ttlockListPasscodes } from "../ttlock/ttlock.passcode";
import { getDeviceHealthAccessTokenForTtlockLock } from "../ttlock/ttlock.deviceHealth.auth";
import { assertConfirmedPasscodeChange, persistConfirmedGuestPasscodeWindow,
  staleProgrammedGuestCodeWindow, assertConfirmedLegacyCodeWindow } from "../services/reservation-guest-access-window";
import { NfcCardStatus } from "@prisma/client";
import { unassignAllNfcForReservation } from "../services/nfc.service";
import { unassignGuestNfcForReservation } from "../services/nfc.service";
import { processPendingCleaningConfirmations } from "../services/cleaning-confirmation-dispatch.service";
import { processCleaningIssueRecoveries } from "../services/cleaning-issue-recovery.service.js";
import {
  markGuestJourneyReadyForArrival,
  scheduleGuestJourneyAccess,
} from "../services/guest-journey.service";
import {
  runGuestJourneyShadowCycle,
} from "../services/guest-journey-shadow-cycle.service";
import {
  runGuestJourneyEngineCycle,
} from "../services/guest-journey-engine-cycle.service";
import {
  runGuestJourneyCoordinationCycle,
} from "../services/guest-journey-coordination-cycle.service";
import {
  runGuestJourneyOwnerRuntimeCycle,
} from "../services/guest-journey-owner-runtime-cycle.service";
import {
  runGuestJourneyMissionControlCycle,
} from "../services/guest-journey-mission-control-cycle.service";
import {
  runGuestJourneyCommunicationsOwnerCycle,
} from "../services/guest-journey-communications-owner-cycle.service";
import { runCleaningFollowupClaimCycle } from "../services/cleaning-followup-cycle.service.js";
import { runPinAIConnectBillingCycle } from "../pin-ai/fee-connect-cycle.service.js";
import { createPinAIConnectStripeProvider } from "../pin-ai/fee-connect-stripe.provider.js";
import { createCleaningFollowupCycleRepository } from "../services/cleaning-followup-cycle.prisma.js";
import { createCleaningFollowupReceiptStore } from "../services/cleaning-followup-receipt.prisma.js";
import { shouldRunCleaningFollowupClaimCycle } from "../services/cleaning-followup-cadence.policy.js";
import { deliverClaimedCleanerFollowup } from "../services/cleaning-followup-delivery.service.js";
import { reconcileCleaningFollowupDeliveryEvidence } from "../services/cleaning-followup-delivery-reconciliation.service.js";
import { persistCleaningHostAttention } from "../services/cleaning-followup-host-attention.service.js";
import { queueCleaningHostAttentionNotice } from "../services/cleaning-followup-host-notice.service.js";
import { deliverCleaningHostAttentionNotice } from "../services/cleaning-followup-host-delivery.service.js";
import {
  isGuestJourneyAccessOwnerScope,
} from "../services/guest-journey-access-owner.config";
import {
  isGuestOperationalSmsEligible,
} from "../services/guest-journey-access-communications-bridge.policy";
import {
  resolveGuestJourneyAccessOwnerHandoff,
} from "../services/guest-journey-access-owner-handoff.service";
import {
  runGuestJourneyAccessOwnerCycle,
} from "../services/guest-journey-access-owner-cycle.service";
import {
  runGuestJourneyFinancialOwnerCycle,
} from "../services/guest-journey-financial-owner-cycle.service";
import {
  runGuestJourneyComplianceOwnerCycle,
} from "../services/guest-journey-compliance-owner-cycle.service";
import {
  resolveGuestJourneyActivationControlPlaneConfig,
  type GuestJourneyActivationControlPlaneConfig,
} from "../services/guest-journey-activation-control-plane.service";
import {
  evaluateGuestJourneyRuntimeTick,
  initializeGuestJourneyRuntimeState,
  type GuestJourneyRuntimeContext,
} from "../services/guest-journey-runtime-state.service";
import {
  evaluateGuestAccessReadiness,
} from "../services/guest-access-readiness.service";
import {
  resolveGuestAccessAdmissionE14Config,
} from "../e14/guest-access-admission-fence.config.e14";
import {
  guestAccessProvisionClaimableWhere,
} from "../e14/guest-access-admission-fence.policy.e14";
import {
  executeGuestAccessProvisioningWithFence,
} from "../e14/guest-access-admission-fence.service.e14";
import {
  selectGuestAccessReservationTarget,
} from "../e14/guest-access-reservation-target.e14";
import {
  GUEST_ACCESS_ADMISSION_SAFETY_INTERVAL_MS,
  runGuestAccessAdmissionSafetyCycle,
} from "../e14/guest-access-admission-safety-cycle.e14";
import {
  resolveGuestAccessAmbiguityE15Config,
} from "../e15/guest-access-ambiguity-reconciliation.config.e15";
import {
  runGuestAccessAmbiguityReconciliationCycle,
} from "../e15/guest-access-ambiguity-reconciliation.e15";


console.log("[reservation.worker] BOOT", new Date().toISOString());

function phoneToPasscode(phone?: string) {
  if (!phone) return null;

  // quitar todo lo que no sea número
  const digits = phone.replace(/\D/g, "");

  // usar los últimos 7 dígitos
  if (digits.length >= 7) {
    return digits.slice(-7);
  }

  return null;
}

// ===== TTLOCK MODE =====
// 1 = Bluetooth / SDK
// 2 = Gateway (recomendado producción)
const TTLOCK_ADD_TYPE = Number(process.env.TTLOCK_ADD_TYPE ?? 2);
const TTLOCK_DELETE_TYPE = Number(process.env.TTLOCK_DELETE_TYPE ?? 2);

// ====== CONFIG ======
const WORKER_NAME = 'reservation.worker';
const POLL_MS = Number(process.env.RESERVATION_WORKER_POLL_MS ?? 10_000);
const BATCH_SIZE = Number(process.env.RESERVATION_WORKER_BATCH_SIZE ?? 20);
const GUEST_ACCESS_ADMISSION_E14_CONFIG =
  resolveGuestAccessAdmissionE14Config(
    process.env
  );
const GUEST_ACCESS_AMBIGUITY_E15_CONFIG =
  resolveGuestAccessAmbiguityE15Config(
    process.env
  );
const GUEST_ACCESS_PROVISION_OWNER_ID = [
  WORKER_NAME,
  process.env.RAILWAY_REPLICA_ID ??
    process.env.RAILWAY_DEPLOYMENT_ID ??
    String(process.pid),
].join(":");

// E13 resolves the real E11 control plane during controlled async startup so
// invalid profiles can be recorded durably. This deterministic empty-env
// profile is only a safe in-memory fallback; it never activates an APMS stage.
const GUEST_JOURNEY_SAFE_OFF_CONFIG =
  resolveGuestJourneyActivationControlPlaneConfig({});

let GUEST_JOURNEY_ACTIVATION_CONTROL_PLANE_CONFIG:
  GuestJourneyActivationControlPlaneConfig =
    GUEST_JOURNEY_SAFE_OFF_CONFIG;
let {
  shadow: GUEST_JOURNEY_SHADOW_CONFIG,
  internalReconcile: GUEST_JOURNEY_INTERNAL_RECONCILE_CONFIG,
  coordination: GUEST_JOURNEY_COORDINATION_CONFIG,
  ownerRuntime: GUEST_JOURNEY_OWNER_RUNTIME_CONFIG,
  missionControl: GUEST_JOURNEY_MISSION_CONTROL_CONFIG,
  communicationsOwner: GUEST_JOURNEY_COMMUNICATIONS_OWNER_CONFIG,
  accessOwner: GUEST_JOURNEY_ACCESS_OWNER_CONFIG,
  financialOwner: GUEST_JOURNEY_FINANCIAL_OWNER_CONFIG,
  complianceOwner: GUEST_JOURNEY_COMPLIANCE_OWNER_CONFIG,
} = GUEST_JOURNEY_SAFE_OFF_CONFIG.configs;
let guestJourneyRuntimeContext:
  GuestJourneyRuntimeContext | null = null;

function applyGuestJourneyActivationConfig(
  config: GuestJourneyActivationControlPlaneConfig
) {
  GUEST_JOURNEY_ACTIVATION_CONTROL_PLANE_CONFIG =
    config;
  GUEST_JOURNEY_SHADOW_CONFIG =
    config.configs.shadow;
  GUEST_JOURNEY_INTERNAL_RECONCILE_CONFIG =
    config.configs.internalReconcile;
  GUEST_JOURNEY_COORDINATION_CONFIG =
    config.configs.coordination;
  GUEST_JOURNEY_OWNER_RUNTIME_CONFIG =
    config.configs.ownerRuntime;
  GUEST_JOURNEY_MISSION_CONTROL_CONFIG =
    config.configs.missionControl;
  GUEST_JOURNEY_COMMUNICATIONS_OWNER_CONFIG =
    config.configs.communicationsOwner;
  GUEST_JOURNEY_ACCESS_OWNER_CONFIG =
    config.configs.accessOwner;
  GUEST_JOURNEY_FINANCIAL_OWNER_CONFIG =
    config.configs.financialOwner;
  GUEST_JOURNEY_COMPLIANCE_OWNER_CONFIG =
    config.configs.complianceOwner;
}

let guestJourneyShadowCursor:
  string | null = null;
let guestJourneyInternalReconcileCursor:
  string | null = null;
let guestJourneyCoordinationCursor:
  string | null = null;
let guestJourneyMissionControlCursor:
  string | null = null;
let cleaningFollowupLastRunAtMs: number | null = null;
const REMINDER_HOURS = Number(
  process.env.GUEST_LINK_REMINDER_HOURS ??
    24
);

async function processGuestVerificationReminders(
  now: Date
) {
  const reminderFrom = new Date(
    now.getTime() +
      (REMINDER_HOURS - 1) *
        60 *
        60 *
        1000
  );

  const reminderTo = new Date(
    now.getTime() +
      (REMINDER_HOURS + 1) *
        60 *
        60 *
        1000
  );

  const reservations =
    await prisma.reservation.findMany({
      where: {
        status:
          ReservationStatus.ACTIVE,
        // Imported Channex bookings do not consume the Direct Booking
        // reminder batch, including old journeys still marked pending.
        AND: [{ OR: [
          { externalProvider: null },
          { externalProvider: { not: "CHANNEX", mode: "insensitive" } },
          { externalId: null },
          { externalId: "" },
        ] }],
        checkIn: {
          gte: reminderFrom,
          lte: reminderTo,
        },
        checkOut: {
          gt: now,
        },
        guestToken: {
          not: null,
        },
        guestJourney: {
          is: {
            currentState:
              GuestJourneyState
                .VERIFICATION_PENDING,
          },
        },
        OR: [
          {
            guestLinkReminderLogs: {
              none: {
                kind:
                  "VERIFICATION_REMINDER",
              },
            },
          },
          {
            guestLinkReminderLogs: {
              some: {
                kind:
                  "VERIFICATION_REMINDER",
                status: "FAILED",
              },
            },
          },
        ],
      },
      take: BATCH_SIZE,
      orderBy: {
        checkIn: "asc",
      },
      select: {
        id: true,
        reservationNumber: true,
      },
    });

  if (reservations.length === 0) {
    return;
  }

  log(
    "processGuestVerificationReminders",
    {
      count: reservations.length,
    }
  );

  for (const reservation of reservations) {
    try {
      const result =
        await sendGuestVerificationReminder(
          prisma,
          reservation.id
        );

      log(
        "Guest verification reminder processed",
        {
          reservationNumber:
            reservation.reservationNumber ??
            null,
          reservationId:
            reservation.id,
          reminderStatus:
            result.reminderStatus,
          emailStatus:
            result.emailStatus,
          smsStatus:
            result.smsStatus,
          skippedReason:
            result.skippedReason ??
            null,
        }
      );
    } catch (error) {
      errLog(
        "Guest verification reminder FAILED",
        {
          reservationNumber:
            reservation.reservationNumber ??
            null,
          reservationId:
            reservation.id,
          error:
            toErrString(error),
        }
      );
    }
  }
}

async function processPreCheckinMessages(
  now: Date
) {

  let cursor: string | undefined;
  while (true) {
  const upcoming =
    await prisma.reservation.findMany({
      where: {
        AND: [
          {
            OR: [
              {
                checkIn: {
                  gt: now,
                  lte: new Date(
                    now.getTime() + GUEST_ARRIVAL_LEAD_MS
                  ),
                },
              },
              {
                checkIn: {
                  lte: now,
                },
                checkOut: {
                  gt: now,
                },
              },
            ],
          },
          {
            OR: [
              {
                guestEmail: {
                  not: null,
                },
                messageDispatchLogs: { none: { type: "PRECHECKIN", channel: "email", status: { in: ["SENT", "E7_OWNED", "LEGACY_IN_FLIGHT"] } } },
              },
              {
                guestPhone: {
                  not: null,
                },
                messageDispatchLogs: { none: { type: "PRECHECKIN", channel: "sms", status: { in: ["SENT", "E7_OWNED", "LEGACY_IN_FLIGHT"] } } },
              },
            ],
          },
        ],
        paymentState:
          PaymentState.PAID,
        status:
          ReservationStatus.ACTIVE,
        cancelledAt: null,
      },
      select: {
        id: true,
        reservationNumber: true,
        propertyId: true,
        property: {select:{organizationId:true}},
        source: true,
        guestEmail: true,
        guestPhone: true,
        externalRaw: true,
        externalProvider: true,
        externalId: true,
        checkIn: true,
        createdAt: true,
      },
      take: 50,
      orderBy: { id: "asc" },
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });

  if (upcoming.length === 0) {
    return;
  }

  log(
    "processPreCheckinMessages",
    {
      count: upcoming.length,
    }
  );

  for (const reservation of upcoming) {
    if (process.env.GUEST_JOURNEY_DIRECT_PRECHECKIN_EXECUTE === "1" && directPrecheckinOwnsReservation(directPrecheckinScope(process.env),reservation)) {
      try {
        await materializeDirectPrecheckinIfOwned(prisma,reservation,now);
      } catch (error) {
        errLog("APMS Direct pre-check-in materialization failed",toErrString(error));
      }
      // A selected APMS reservation never falls through to Legacy on an error.
      continue;
    }
    // Keep the original email window; only the pending SMS catches up during a stay.
    if (reservation.guestEmail && (now < reservation.checkIn || reservation.createdAt >= reservation.checkIn)) {
      try {
        const emailResult =
          await sendPreCheckinEmail(
            prisma,
            reservation.id
          );

        log(
          "Pre-checkin email processed",
          {
            reservationNumber:
              reservation.reservationNumber ??
              null,
            reservationId:
              reservation.id,
            status:
              emailResult.status ?? null,
            skipped:
              emailResult.skipped === true,
          }
        );

      } catch (error) {
        errLog(
          "Pre-checkin email crashed",
          {
            reservationNumber:
              reservation.reservationNumber ??
              null,
            reservationId:
              reservation.id,
            error:
              toErrString(error),
          }
        );
      }
    }

    if (!reservation.guestPhone) {
      continue;
    }

    if (
      !isGuestOperationalSmsEligible(reservation)
    ) {
      log(
        "Pre-checkin SMS skipped",
        {
          reservationNumber:
            reservation.reservationNumber ??
            null,
          reservationId:
            reservation.id,
          reason:
            "SMS_CONSENT_NOT_GRANTED",
        }
      );

      continue;
    }

    try {
      await sendPreCheckinSms(
        prisma,
        reservation.id,
        now
      );
    } catch (error) {
      errLog(
        "Pre-checkin SMS crashed",
        {
          reservationNumber:
            reservation.reservationNumber ??
            null,
          reservationId:
            reservation.id,
          error:
            toErrString(error),
        }
      );
    }
  }
  cursor = upcoming[upcoming.length - 1]!.id;
  if (upcoming.length < 50) return;
  }
}

// Si quieres permitir activación sin pago (por pruebas), pon ALLOW_UNPAID=1
const ALLOW_UNPAID = process.env.ALLOW_UNPAID === '1';

// SMS flags (separados)
const GUEST_SMS_ENABLED = process.env.GUEST_SMS_ENABLED === '1'; // recomendado: 0 hasta prod

function fmtUtc(d: Date) {
  return new Date(d).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

// ====== UTILS ======
function log(...args: any[]) {
  console.log(`[${new Date().toISOString()}] [${WORKER_NAME}]`, ...args);
}

function errLog(...args: any[]) {
  console.error(`[${new Date().toISOString()}] [${WORKER_NAME}]`, ...args);
}

function toErrString(e: unknown) {
  if (e instanceof Error) return `${e.name}: ${e.message}\n${e.stack ?? ''}`.trim();
  return String(e);
}

function maskPasscode(code: string) {
  if (code.length <= 2) return '**';
  return `${code.slice(0, 1)}***${code.slice(-1)}`;
}

function generatePasscode(len = 8) {
  let s = '';
  for (let i = 0; i < len; i++) s += Math.floor(Math.random() * 10);
  return s;
}

function formatLocal(dt: Date) {
  // Sin timezone específica por property por ahora; mejora futura
  return dt.toLocaleString();
}

// ====== TTLOCK ACTIONS (GUEST PASSCODE) ======

/**
 * Activa un AccessGrant según el método.
 * Implementado: PASSCODE_TIMEBOUND (TTLock keyboard pwd)
 */

// ====== STAFF HOOKS (CLEANING NFC/eKEY) ======

/**
 * Activación STAFF (NFC/eKey) – Hook.
 * Por ahora NO llama TTLock (para no romperte si el driver NFC no está listo).
 * Cuando conectes NFC real, implementas aquí.
 */
async function activateStaffAccess(_assignment: any, _grant: any) {
  // TODO: conectar TTLock NFC/eKey.
  return { ttlockPayload: null, ttlockRefId: null };
}

/**
 * Revocación STAFF – Hook.
 * Si tu staff usa TTLock NFC/eKey, aquí llamas delete/revoke.
 */
async function revokeStaffAccess(_assignment: any, _grant: any) {
  // TODO: conectar TTLock NFC/eKey revoke.
  return true;
}

// ====== CORE QUERIES (GUEST ONLY) ======

async function fetchDueCheckins(now: Date) {
  const provisionThrough = new Date(
    now.getTime() + GUEST_ARRIVAL_LEAD_MS
  );

  return prisma.reservation.findMany({
    where: {
      status: ReservationStatus.ACTIVE,
      cancelledAt: null,
      paymentState: PaymentState.PAID,
      ...(GUEST_ACCESS_ADMISSION_E14_CONFIG.enabled
        ? {
            guestAccessReleaseStatus:
              GuestAccessReleaseStatus.ELIGIBLE,
          }
        : {}),
      checkIn: {
        lte: provisionThrough,
      },
      checkOut: {
        gt: now,
      },
      accessGrants: {
        some: {
          type: AccessGrantType.GUEST,
          method:
            AccessMethod.PASSCODE_TIMEBOUND,
          status: AccessStatus.PENDING,
          startsAt: {
            lte: provisionThrough,
          },
          endsAt: {
            gt: now,
          },
          ...(GUEST_ACCESS_ADMISSION_E14_CONFIG.enabled
            ? guestAccessProvisionClaimableWhere(now)
            : {}),
        },
        none: {
          type: AccessGrantType.GUEST,
          status: AccessStatus.ACTIVE,
          endsAt: {
            gt: now,
          },
        },
      },
    },
    take: BATCH_SIZE,
    orderBy: {
      checkIn: "asc",
    },
    include: {
           property: {
        select: {
          organizationId: true,
          name: true,
          complexName: true,
          unitNumber: true,
          timezone: true,
        },
      },
      accessGrants: {
        where: {
          type: AccessGrantType.GUEST,
          method:
            AccessMethod.PASSCODE_TIMEBOUND,
          status: AccessStatus.PENDING,
          startsAt: {
            lte: provisionThrough,
          },
          endsAt: {
            gt: now,
          },
          ...(GUEST_ACCESS_ADMISSION_E14_CONFIG.enabled
            ? guestAccessProvisionClaimableWhere(now)
            : {}),
        },
        orderBy: {
          startsAt: "asc",
        },
        ...(GUEST_ACCESS_ADMISSION_E14_CONFIG.enabled
          ? {}
          : { take: 5 }),
        include: {
          lock: true,
        },
      },
    },
  });
}
async function fetchDueCheckouts(now: Date) {
  // Only the Legacy revocation queue can exclude work the recovery engine
  // cannot claim. Leave the Guest Journey ownership handoff unchanged.
  const dueGrant: import("@prisma/client").Prisma.AccessGrantWhereInput = {
    type: AccessGrantType.GUEST,
    status: AccessStatus.ACTIVE,
    endsAt: { lte: now },
    ...(!GUEST_JOURNEY_ACCESS_OWNER_CONFIG.enabled ? {
      OR: [
        { recoveryOperation: null },
        { recoveryOperation: { not: ACCESS_RECOVERY_OPERATION.REVOKE } },
        {
          recoveryOperation: ACCESS_RECOVERY_OPERATION.REVOKE,
          recoveryExhaustedAt: null,
          OR: [
            { recoveryNextAttemptAt: null },
            { recoveryNextAttemptAt: { lte: now } },
          ],
        },
      ],
    } : {}),
  };
  return prisma.reservation.findMany({
    where: {
      accessGrants: { some: dueGrant },
    },
    take: BATCH_SIZE,
    orderBy: { updatedAt: 'asc' },
    include: {
      property: { select: { organizationId: true } }, // ✅ añadido
      accessGrants: {
        where: dueGrant,
        orderBy: { endsAt: 'asc' },
        take: 10,
        include: { lock: true },
      },
    },
  });
}

// ====== CLEANING (STAFF) QUERIES ======

async function fetchDueCleaningAssignments(now: Date) {
  return prisma.staffAssignment.findMany({
    where: {
      status: StaffAssignmentStatus.SCHEDULED,
      startsAt: { lte: now },
      endsAt: { gt: now },
      staffMember: { isActive: true },
    },
    take: BATCH_SIZE,
    orderBy: { startsAt: 'asc' },
    include: {
      reservation: { include: { property: true } },
      staffMember: true,
      accessGrant: { include: { lock: true } },
    },
  });
}

async function fetchDueCleaningEnds(now: Date) {
  return prisma.staffAssignment.findMany({
    where: {
      status: StaffAssignmentStatus.ACTIVE,
      endsAt: { lte: now },
      accessGrantId: { not: null },
    },
    take: BATCH_SIZE,
    orderBy: { endsAt: 'asc' },
    include: {
      reservation: { include: { property: true } },
      staffMember: true,
      accessGrant: { include: { lock: true } },
    },
  });
}

async function ensureStaffGrantForAssignment(a: any) {
  if (a.accessGrant) return a.accessGrant;

  // Primer lock activo de la property (simple y estable para ahora)
  const lock = await prisma.lock.findFirst({
    where: { propertyId: a.reservation.propertyId, isActive: true },
    orderBy: { createdAt: 'asc' },
  });

  if (!lock) throw new Error(`No active lock found for property ${a.reservation.propertyId}`);

  const grant = await prisma.accessGrant.create({
    data: {
      lockId: lock.id,
      reservationId: a.reservationId,

      type: AccessGrantType.STAFF,
      staffMemberId: a.staffMemberId,

      // Placeholder: hasta que conectes TTLock NFC (si amplías enums, lo ajustas)
      method: AccessMethod.AUTHORIZED_ADMIN,

      status: AccessStatus.PENDING,
      startsAt: a.startsAt,
      endsAt: a.endsAt,

      // guardamos referencia NFC si existe
      ttlockRefId: a.staffMember.ttlockCardRef ?? null,
    },
    include: { lock: true },
  });

  await prisma.staffAssignment.update({
    where: { id: a.id },
    data: { accessGrantId: grant.id },
  });

  return grant;
}

// ====== PROCESSORS ======

async function processGuestAccessReleaseRepairs(
  now: Date
) {
  const grants =
    await prisma.accessGrant.findMany({
      where: {
        type: AccessGrantType.GUEST,
        method:
          AccessMethod.PASSCODE_TIMEBOUND,
        status: AccessStatus.ACTIVE,
        ttlockKeyboardPwdId: {
          not: null,
        },
        secureAccessCode: {
          isNot: null,
        },
        reservation: {
          is: {
            status:
              ReservationStatus.ACTIVE,
            checkOut: {
              gt: now,
            },
            guestJourney: {
              is: {
                currentState: {
                  in: [
                    GuestJourneyState
                      .VERIFICATION_COMPLETED,
                    GuestJourneyState
                      .ACCESS_SCHEDULED,
                    GuestJourneyState
                      .READY_FOR_ARRIVAL,
                  ],
                },
              },
            },
          },
        },
        OR: [
          {
            reservation: {
              is: {
                guestAccessReleaseStatus: {
                  not:
                    GuestAccessReleaseStatus
                      .RELEASED,
                },
              },
            },
          },
          {
            reservation: {
              is: {
                guestAccessReleasedAt:
                  null,
              },
            },
          },
          {
            reservation: {
              is: {
                guestJourney: {
                  is: {
                    currentState:
                      GuestJourneyState
                        .VERIFICATION_COMPLETED,
                  },
                },
              },
            },
          },
        ],
      },
      take: BATCH_SIZE,
      orderBy: {
        lastAppliedAt: "asc",
      },
      select: {
        id: true,
        reservationId: true,
        lastAppliedAt: true,
        reservation: {
          select: {
            id: true,
            reservationNumber: true,
            guestAccessReleasedAt: true,
          },
        },
      },
    });

  if (grants.length === 0) {
    return;
  }

  log(
    "Guest access release repairs found",
    {
      count: grants.length,
    }
  );

  for (const grant of grants) {
    if (
      !grant.reservationId ||
      !grant.reservation
    ) {
      continue;
    }

    try {
      const accessReleasedAt =
        grant.reservation
          .guestAccessReleasedAt ??
        grant.lastAppliedAt ??
        now;

      const guestJourneyResult =
        await prisma.$transaction(
          async (tx) => {
            await tx.reservation.update({
              where: {
                id: grant.reservation!.id,
              },
              data: {
                guestAccessReleaseStatus:
                  GuestAccessReleaseStatus
                    .RELEASED,
                guestAccessReleasedAt:
                  accessReleasedAt,
                guestAccessReleaseLastError:
                  null,
              },
            });

            return scheduleGuestJourneyAccess(
              tx,
              grant.reservation!.id,
              grant.id
            );
          }
        );

      await prisma.accessGrant.update({
        where: {
          id: grant.id,
        },
        data: {
          lastError: null,
        },
      });

      log(
        "Guest access release repaired",
        {
          reservationNumber:
            grant.reservation
              .reservationNumber ?? null,
          reservationId:
            grant.reservation.id,
          accessGrantId: grant.id,
          guestJourneyState:
            guestJourneyResult.currentState,
          guestJourneyTransitioned:
            guestJourneyResult.transitioned,
        }
      );
    } catch (error) {
      const message =
        toErrString(error);

      await prisma.accessGrant
        .update({
          where: {
            id: grant.id,
          },
          data: {
            lastError:
              `GUEST_ACCESS_RELEASE_REPAIR_FAILED:${message}`,
          },
        })
        .catch(() => {});

      errLog(
        "Guest access release repair FAILED",
        {
          reservationNumber:
            grant.reservation
              .reservationNumber ?? null,
          reservationId:
            grant.reservation.id,
          accessGrantId: grant.id,
          error: message,
        }
      );
    }
  }
}

// Advance delivery leaves the journey scheduled. Move it to ready at T-2h
// without programming the lock again or sending another code.
async function advanceScheduledArrivals(now: Date) {
  const due = await prisma.accessGrant.findMany({
    where: {
      type: AccessGrantType.GUEST, method: AccessMethod.PASSCODE_TIMEBOUND,
      status: AccessStatus.ACTIVE, endsAt: { gt: now },
      ttlockKeyboardPwdId: { not: null }, secureAccessCode: { isNot: null },
      reservation: { is: {
        status: ReservationStatus.ACTIVE, paymentState: PaymentState.PAID, cancelledAt: null,
        checkIn: { lte: new Date(now.getTime() + GUEST_READY_LEAD_MS) },
        checkOut: { gt: now }, guestAccessReleaseStatus: GuestAccessReleaseStatus.RELEASED,
        guestAccessReleasedAt: { not: null },
        guestJourney: { is: { currentState: GuestJourneyState.ACCESS_SCHEDULED } },
      } },
    },
    select: { id: true, startsAt: true, endsAt: true,
      reservation: { select: { id: true, checkIn: true, checkOut: true } } },
    orderBy: { startsAt: "asc" }, take: BATCH_SIZE,
  });
  for (const grant of due) {
    const r = grant.reservation;
    if (!r || +grant.startsAt !== +r.checkIn || +grant.endsAt !== +r.checkOut) continue;
    try {
      await prisma.$transaction(tx => markGuestJourneyReadyForArrival(tx, r.id, grant.id, now));
    } catch (error) {
      errLog("Scheduled arrival transition failed", { accessGrantId: grant.id, error: toErrString(error) });
    }
  }
}

async function processCheckins(now: Date) {
  const reservations =
    await fetchDueCheckins(now);

  log("processCheckins result", {
    count: reservations.length,
  });

  if (reservations.length === 0) return;

  for (const reservation of reservations) {
    const accessGrantsToProcess =
      GUEST_ACCESS_ADMISSION_E14_CONFIG.enabled
        ? (() => {
            const target =
              selectGuestAccessReservationTarget(
                reservation.accessGrants,
                {
                  checkIn: reservation.checkIn,
                  checkOut: reservation.checkOut,
                }
              );

            return target ? [target] : [];
          })()
        : reservation.accessGrants;

    for (const grant of accessGrantsToProcess) {
      if (
        grant.type !== AccessGrantType.GUEST ||
        grant.method !==
          AccessMethod.PASSCODE_TIMEBOUND
      ) {
        continue;
      }

      // Never program a stale grant after a stay change.
      if (+grant.startsAt !== +reservation.checkIn || +grant.endsAt !== +reservation.checkOut) continue;

      const accessOwnerInScope =
        isGuestJourneyAccessOwnerScope(
          GUEST_JOURNEY_ACCESS_OWNER_CONFIG,
          {
            organizationId:
              reservation.property
                ?.organizationId,
            propertyId:
              reservation.propertyId,
          }
        );
      const accessHandoff =
        await resolveGuestJourneyAccessOwnerHandoff(
          prisma,
          {
            accessOwnerInScope,
            reservationId:
              reservation.id,
            organizationId:
              reservation.property
                ?.organizationId,
            propertyId:
              reservation.propertyId,
            operation: "PROVISION",
            now,
            internalReconcile: {
              enabled:
                GUEST_JOURNEY_INTERNAL_RECONCILE_CONFIG.enabled,
              horizonDays:
                GUEST_JOURNEY_INTERNAL_RECONCILE_CONFIG.horizonDays,
              lookbackDays:
                GUEST_JOURNEY_INTERNAL_RECONCILE_CONFIG.lookbackDays,
            },
            coordination: {
              enabled:
                GUEST_JOURNEY_COORDINATION_CONFIG.enabled,
              horizonDays:
                GUEST_JOURNEY_COORDINATION_CONFIG.horizonDays,
              lookbackDays:
                GUEST_JOURNEY_COORDINATION_CONFIG.lookbackDays,
            },
          }
        );

      if (
        accessHandoff.owner ===
        "ACCESS_OWNER"
      ) {
        log(
          "legacy guest access provisioning yielded to Guest Journey ACCESS owner",
          {
            reservationId:
              reservation.id,
            accessGrantId: grant.id,
            intentId:
              accessHandoff.intentId,
          }
        );
        continue;
      }

      if (
        accessHandoff.owner ===
        "APMS_PENDING"
      ) {
        log(
          "legacy guest access provisioning deferred pending Guest Journey ACCESS coordination",
          {
            reservationId:
              reservation.id,
            accessGrantId: grant.id,
            handoffReason:
              accessHandoff.reason,
          }
        );
        continue;
      }

      if (
        accessHandoff.owner === "BLOCKED"
      ) {
        errLog(
          "legacy guest access provisioning blocked by APMS ownership fence",
          {
            reservationId:
              reservation.id,
            accessGrantId: grant.id,
            intentId:
              accessHandoff.intentId,
            handoffReason:
              accessHandoff.reason,
            errorCode:
              accessHandoff.errorCode,
          }
        );
        continue;
      }

      try {
        const organizationId =
          reservation.property?.organizationId;

        if (!organizationId) {
          await prisma.accessGrant.update({
            where: {
              id: grant.id,
            },
            data: {
              status: AccessStatus.FAILED,
              lastError:
                "Missing reservation.property.organizationId",
            },
          });

          if (GUEST_ACCESS_ADMISSION_E14_CONFIG.enabled) {
            break;
          }
          continue;
        }

        // Billing siempre antes de TTLock.
        const entitled =
          await isOrgEntitled(
            organizationId,
            now
          );

        if (!entitled.ok) {
          await prisma.accessGrant.update({
            where: {
              id: grant.id,
            },
            data: {
              status: AccessStatus.SUSPENDED,
              lastError: `Blocked by billing: ${entitled.reason}`,
            },
          });

          if (GUEST_ACCESS_ADMISSION_E14_CONFIG.enabled) {
            break;
          }
          continue;
        }

        let activation: any;

        if (GUEST_ACCESS_ADMISSION_E14_CONFIG.enabled) {
          const fencedActivation =
            await executeGuestAccessProvisioningWithFence(
              prisma,
              {
                accessGrantId: grant.id,
                reservationId: reservation.id,
                ownerId:
                  GUEST_ACCESS_PROVISION_OWNER_ID,
                evaluateReadiness:
                  async (
                    reservationId,
                    evaluatedAt
                  ) =>
                    evaluateGuestAccessReadiness(
                      prisma,
                      reservationId,
                      {
                        persist: true,
                        now: evaluatedAt,
                        expectedScope: {
                          organizationId,
                          propertyId:
                            reservation.propertyId,
                        },
                      }
                    ),
                executePhysical: () =>
                  activateGrant(grant.id),
              }
            );

          if (
            fencedActivation.status !==
            "SUCCEEDED"
          ) {
            log(
              "Guest access provisioning deferred by E14",
              {
                reservationNumber:
                  reservation.reservationNumber ?? null,
                reservationId: reservation.id,
                accessGrantId: grant.id,
                status: fencedActivation.status,
                reason: fencedActivation.reason,
              }
            );
            break;
          }

          activation =
            fencedActivation.activation as any;

          if (!fencedActivation.fenceCleared) {
            errLog(
              "Guest access activation succeeded but E14 fence cleanup lost CAS",
              {
                reservationId: reservation.id,
                accessGrantId: grant.id,
                attemptCount:
                  fencedActivation.attemptCount,
              }
            );
          }

        } else {
          // Confirma que el grant todavía está PENDING.
          const claimed =
            await prisma.accessGrant.updateMany({
              where: {
                id: grant.id,
                status: AccessStatus.PENDING,
              },
              data: {
                lastError: null,
              },
            });

          if (claimed.count === 0) {
            continue;
          }

          // TTLock Brain crea únicamente PASSCODE PERIOD/TIMED.
          activation =
            await activateGrant(grant.id);

          if (
            (activation as any)?.ok !== true
          ) {
            throw new Error(
              `GUEST_PASSCODE_ACTIVATION_FAILED:${
                (activation as any)?.reason ??
                "UNKNOWN"
              }`
            );
          }

        }

        const passcodePlain =
          (activation as any)
            ?.passcodePlain ?? null;

        const accessReleasedAt = new Date();

        const guestJourneyAccessResult =
          await prisma.$transaction(async (tx) => {
            await tx.reservation.update({
              where: {
                id: reservation.id,
              },
              data: {
                guestAccessReleaseStatus:
                  "RELEASED",
                guestAccessReleasedAt:
                  accessReleasedAt,
                guestAccessReleaseLastError:
                  null,
              },
            });

            return scheduleGuestJourneyAccess(
              tx,
              reservation.id,
              grant.id
            );
          });
        
        const guestJourneyReadyResult =
          reservation.checkIn.getTime() > accessReleasedAt.getTime() + GUEST_READY_LEAD_MS
          ? { currentState: guestJourneyAccessResult.currentState, transitioned: false }
          : await prisma.$transaction(
            async (tx) =>
              markGuestJourneyReadyForArrival(
                tx,
                reservation.id,
                grant.id,
                accessReleasedAt
              )
          );

        log("Guest passcode activated", {
          reservationNumber:
            reservation.reservationNumber ??  
              null, 
          reservationId: reservation.id,
          accessGrantId: grant.id,
          method:
            AccessMethod.PASSCODE_TIMEBOUND,
          startsAt:
            grant.startsAt.toISOString(),
          endsAt:
            grant.endsAt.toISOString(),
          guestJourneyState:
            guestJourneyAccessResult.currentState,
          guestJourneyTransitioned:
            guestJourneyAccessResult.transitioned,
          readyForArrivalState:
            guestJourneyReadyResult.currentState,
          readyForArrivalTransitioned:
            guestJourneyReadyResult.transitioned,
        });

        // NFC es complementario y solamente aplica
        // cuando el host eligió PASSCODE_PLUS_NFC.
        if (
          reservation.guestAccessModeSnapshot ===
          "PASSCODE_PLUS_NFC"
        ) {
          try {
            const existingAssignments =
              await prisma.nfcAssignment.findMany({
                where: {
                  reservationId:
                    reservation.id,
                  role:
                    NfcAssignmentRole.GUEST,
                  status: {
                    in: [
                      NfcAssignmentStatus.SCHEDULED,
                      NfcAssignmentStatus.PROVISIONING,
                      NfcAssignmentStatus.ACTIVE,
                      NfcAssignmentStatus.FAILED,
                    ],
                  },
                },
                select: {
                  id: true,
                },
              });

            const guestCardCount = 2;
            const cardsNeeded = Math.max(
              guestCardCount -
                existingAssignments.length,
              0
            );

            if (cardsNeeded > 0) {
              await assignNfcCards(prisma, {
                reservationId:
                  reservation.id,
                ttlockLockId: Number(
                  grant.lock.ttlockLockId
                ),
                propertyId:
                  reservation.propertyId,
                role:
                  NfcAssignmentRole.GUEST,
                startsAt: grant.startsAt,
                endsAt: grant.endsAt,
                count: cardsNeeded,
                skipTtlock: true,
              });
            }

            log("Guest NFC scheduled", {
              reservationNumber:
                reservation.reservationNumber ??
                null,
              reservationId:
                reservation.id,
              requiredCards: guestCardCount,
              existingCards:
                existingAssignments.length,
              scheduledCards: cardsNeeded,
            });
          } catch (error) {
            errLog(
              "Guest NFC scheduling FAILED",
              {
                reservationNumber:
                  reservation.reservationNumber ??
                  null,
                reservationId:
                  reservation.id,
                accessGrantId: grant.id,
                error:
                  toErrString(error),
              }
            );
          }
        }

        const reservationNumber =
          reservation.reservationNumber ??
          "Pending";
        const guestLanguage = resolveGuestLanguage(
          reservation.preferredLanguage
        );

        const emailSubject =
          `${guestLanguage === "es" ? "Su acceso Pin&Go está listo - Reservación" : "Your Pin&Go access is ready - Reservation"} #${reservationNumber}`;

        const guestReplyTo =
          await resolveOrganizationGuestReplyTo(
            prisma,
            reservation.property.organizationId
          );

        const emailDeliveryResult =
          await sendLoggedEmail({
            prisma,
            type: "GUEST_ACCESS_PASSCODE",
            to: reservation.guestEmail,
            subject: emailSubject,
            reservationId: reservation.id,
            propertyId:
              reservation.propertyId,
            organizationId:
              reservation.property.organizationId,

            // No guardar el passcode en logs.
            retryPayload: {
              reservationNumber,
              accessGrantId: grant.id,
              validFrom:
                grant.startsAt.toISOString(),
              validUntil:
                grant.endsAt.toISOString(),
              preferredLanguage:
                guestLanguage,
            },

            send: async () => {
              if (!passcodePlain) {
                throw new Error(
                  "GUEST_PASSCODE_MISSING_FOR_EMAIL"
                );
              }

              return sendGuestAccessPasscodeEmail({
                guestAppUrl: guestAppActivationUrl(reservation, new Date(), process.env),
                arrivalLocation: formatPropertyArrivalLocation(reservation.property, guestLanguage),
                to: String(
                  reservation.guestEmail ?? ""
                ),
                replyTo: guestReplyTo.email,
                reservationNumber,
                guestName:
                  reservation.guestName,
                propertyName:
                  reservation.property.name,
                passcode:
                  String(passcodePlain),
                unlockKey:
                  grant.unlockKey ?? "#",
                validFrom:
                  grant.startsAt,
                validUntil:
                  grant.endsAt,
                propertyTimeZone:
                  reservation.property.timezone,
                preferredLanguage:
                  guestLanguage,
              });
            },
          });

        if (emailDeliveryResult.ok) {
          log("Guest access email sent", {
            reservationNumber:
              reservation.reservationNumber ??
              null,
            reservationId:
              reservation.id,
            accessGrantId: grant.id,
          });
        } else {
          const emailError =
            emailDeliveryResult.error ??
            "Guest access email was not delivered";

          errLog(
            "Guest access email FAILED",
            {
              reservationNumber:
                reservation.reservationNumber ??
                null,
              reservationId:
                reservation.id,
              accessGrantId: grant.id,
              status:
                emailDeliveryResult.status,
              error: emailError,
            }
          );

          await prisma.reservation.update({
            where: {
              id: reservation.id,
            },
            data: {
              guestAccessReleaseLastError:
                `EMAIL_DELIVERY_FAILED:${emailError}`,
            },
          });
        }

        const guestSmsConsent =
          isGuestOperationalSmsEligible(reservation);

                if (
          GUEST_SMS_ENABLED &&
          guestSmsConsent
        ) {
          try {
            const result =
              await sendGuestPasscodeSms({
                prisma,
                reservationId:
                  reservation.id,
                accessGrantId: grant.id,
                guestName:
                  reservation.guestName,
                guestPhone:
                  reservation.guestPhone,
                code: passcodePlain,
                validFrom: grant.startsAt,
                validUntil: grant.endsAt,
              });

            if (result.ok) {
              log("Guest SMS sent", {
                reservationNumber:
                  reservation.reservationNumber ??
                  null,
                reservationId:
                  reservation.id,
                accessGrantId: grant.id,
              });
            } else if (result.skipped) {
              log("Guest SMS skipped", {
                reservationNumber:
                  reservation.reservationNumber ??
                  null,
                reason: result.error,
              });
            } else {
              throw new Error(
                result.error ??
                  "Unknown SMS error"
              );
            }
                  } catch (error) {
            errLog("Guest SMS FAILED", {
              reservationNumber:
                reservation.reservationNumber ??
                null,
              reservationId:
                reservation.id,
              accessGrantId: grant.id,
              error: toErrString(error),
            });
          }
        } else {
          log("Guest SMS skipped", {
            reservationNumber:
              reservation.reservationNumber ??
              null,
            reservationId:
              reservation.id,
            accessGrantId: grant.id,
            reason: !GUEST_SMS_ENABLED
              ? "GUEST_SMS_DISABLED"
              : "SMS_CONSENT_NOT_GRANTED",
          });
        }

        // E14.1 reservation singleton outcome complete.
        if (GUEST_ACCESS_ADMISSION_E14_CONFIG.enabled) {
          break;
        }
      } catch (error) {
        const message =
          toErrString(error);

        await prisma.accessGrant.update({
          where: {
            id: grant.id,
          },
          data: {
            lastError: message,
          },
        });

        errLog(
          "Guest activation FAILED",
          {
            reservationNumber:
              reservation.reservationNumber ??
              null,
            reservationId:
              reservation.id,
            accessGrantId: grant.id,
            error: message,
          }
        );

        // E14.1 reservation singleton orchestration failed.
        if (GUEST_ACCESS_ADMISSION_E14_CONFIG.enabled) {
          break;
        }
      }
    }
  }
}

async function activateGuestNfcAssignmentsForReservation(params: {
  reservationId: string;
  lockIdTtlock: number;
  startsAt: Date;
  endsAt: Date;
}) {
  const { reservationId, lockIdTtlock, startsAt, endsAt } = params;

  const assigns = await prisma.nfcAssignment.findMany({
    where: {
      reservationId,
      role: "GUEST" as any,
      status: { in: ["ACTIVE", "FAILED", "ENDED"] as any },
    },
    include: { NfcCard: true }, // ✅ OJO: relación se llama NfcCard en tu schema
  });

  let activated = 0;

  for (const a of assigns) {
    const cardId = a.NfcCard?.ttlockCardId;
    if (!cardId) continue;

    try {
      await ttlockChangeCardPeriod({
        lockId: Number(lockIdTtlock),
        cardId: Number(cardId),
        startDate: startsAt.getTime(),
        endDate: endsAt.getTime(),
        changeType: 2, // gateway
      });

      await prisma.$transaction([
        prisma.nfcAssignment.update({
          where: { id: a.id },
          data: { status: NfcAssignmentStatus.ACTIVE, lastError: null },
        }),
        prisma.nfcCard.update({
          where: { id: a.nfcCardId },
          data: { status: NfcCardStatus.ASSIGNED },
        }),
      ]);

      activated++;
    } catch (e) {
      const msg = toErrString(e);
      await prisma.nfcAssignment
        .update({
          where: { id: a.id },
          data: { status: NfcAssignmentStatus.FAILED, lastError: `TTLOCK_ACTIVATE_FAILED: ${msg}` },
        })
        .catch(() => {});
    }
  }

  return { ok: true, activated };
}

async function processCheckouts(now: Date) {
  const reservations =
    await fetchDueCheckouts(now);

  log("processCheckouts result", {
    count: reservations.length,
  });

  if (reservations.length === 0) {
    return;
  }

  log(`Checkouts due: ${reservations.length}`);

  for (const reservation of reservations) {
    for (const grant of reservation.accessGrants) {
      if (
        grant.type !== AccessGrantType.GUEST
      ) {
        continue;
      }

      const accessOwnerInScope =
        isGuestJourneyAccessOwnerScope(
          GUEST_JOURNEY_ACCESS_OWNER_CONFIG,
          {
            organizationId:
              reservation.property
                ?.organizationId,
            propertyId:
              reservation.propertyId,
          }
        );
      const accessHandoff =
        await resolveGuestJourneyAccessOwnerHandoff(
          prisma,
          {
            accessOwnerInScope,
            reservationId:
              reservation.id,
            organizationId:
              reservation.property
                ?.organizationId,
            propertyId:
              reservation.propertyId,
            operation: "REVOKE",
            now,
            internalReconcile: {
              enabled:
                GUEST_JOURNEY_INTERNAL_RECONCILE_CONFIG.enabled,
              horizonDays:
                GUEST_JOURNEY_INTERNAL_RECONCILE_CONFIG.horizonDays,
              lookbackDays:
                GUEST_JOURNEY_INTERNAL_RECONCILE_CONFIG.lookbackDays,
            },
            coordination: {
              enabled:
                GUEST_JOURNEY_COORDINATION_CONFIG.enabled,
              horizonDays:
                GUEST_JOURNEY_COORDINATION_CONFIG.horizonDays,
              lookbackDays:
                GUEST_JOURNEY_COORDINATION_CONFIG.lookbackDays,
            },
          }
        );

      if (
        accessHandoff.owner ===
        "ACCESS_OWNER"
      ) {
        log(
          "legacy guest access revocation yielded to Guest Journey ACCESS owner",
          {
            reservationId:
              reservation.id,
            accessGrantId: grant.id,
            intentId:
              accessHandoff.intentId,
          }
        );
        continue;
      }

      if (
        accessHandoff.owner ===
        "APMS_PENDING"
      ) {
        log(
          "legacy guest access revocation deferred pending Guest Journey ACCESS coordination",
          {
            reservationId:
              reservation.id,
            accessGrantId: grant.id,
            handoffReason:
              accessHandoff.reason,
          }
        );
        continue;
      }

      if (
        accessHandoff.owner === "BLOCKED"
      ) {
        errLog(
          "legacy guest access revocation blocked by APMS ownership fence",
          {
            reservationId:
              reservation.id,
            accessGrantId: grant.id,
            intentId:
              accessHandoff.intentId,
            handoffReason:
              accessHandoff.reason,
            errorCode:
              accessHandoff.errorCode,
          }
        );
        continue;
      }

      try {
        /*
         * El Recovery Engine decide si este grant
         * puede volver a llamar TTLock ahora.
         *
         * Cuando el backoff no ha vencido o el
         * presupuesto se agotó, no se hace ninguna
         * llamada remota.
         */
        const recoveryClaim =
          await claimAccessRecoveryAttempt({
            prisma,
            accessGrantId: grant.id,
            operation:
              ACCESS_RECOVERY_OPERATION.REVOKE,
            now,
          });

        if (!recoveryClaim.claimed) {
          /*
           * No registrar cada RECOVERY_NOT_DUE:
           * el worker corre cada 10 segundos y eso
           * produciría miles de logs innecesarios.
           *
           * El estado queda persistido en Prisma.
           */
          continue;
        }

        /*
         * Revocación del passcode.
         *
         * deactivateGrant() es quien:
         * - llama TTLock;
         * - marca el AccessGrant como REVOKED
         *   cuando TTLock confirma la operación.
         */
        try {
          await deactivateGrant(grant.id);
        } catch (deactivationError) {
          try {
            const recovery =
              await recordAccessRecoveryFailure({
                prisma,
                accessGrantId: grant.id,
                operation:
                  ACCESS_RECOVERY_OPERATION
                    .REVOKE,
                attemptCount:
                  recoveryClaim.attemptCount,
                error: deactivationError,

                /*
                 * El backoff comienza desde el
                 * momento real del fallo, no desde
                 * el inicio general del tick.
                 */
                now: new Date(),
              });

            errLog(
              "Guest access revocation FAILED",
              {
                reservationNumber:
                  reservation.reservationNumber ??
                  null,
                reservationId:
                  reservation.id,
                accessGrantId: grant.id,
                attemptCount:
                  recovery.attemptCount,
                recoveryStateApplied:
                  recovery.applied,
                exhausted:
                  recovery.exhausted,
                nextAttemptAt:
                  recovery.nextAttemptAt
                    ?.toISOString() ?? null,
                error: recovery.lastError,
              }
            );
          } catch (
            recoveryPersistenceError
          ) {
            /*
             * El claim mantiene un lease temporal.
             * Si guardar el fallo también falla,
             * el grant no se ejecutará nuevamente
             * hasta que expire ese lease.
             */
            errLog(
              "Guest access revocation failure could not be persisted",
              {
                reservationNumber:
                  reservation
                    .reservationNumber ?? null,
                reservationId:
                  reservation.id,
                accessGrantId: grant.id,
                attemptCount:
                  recoveryClaim.attemptCount,
                deactivationError:
                  toErrString(
                    deactivationError
                  ),
                recoveryPersistenceError:
                  toErrString(
                    recoveryPersistenceError
                  ),
              }
            );
          }

          /*
           * No ejecutar NFC, checkout SMS ni
           * cleaning-ready como si la revocación
           * hubiese terminado correctamente.
           */
          continue;
        }

        /*
         * TTLock y deactivateGrant terminaron.
         * Limpiamos exclusivamente la memoria del
         * ciclo de recuperación.
         */
        try {
          const recoverySuccess =
            await recordAccessRecoverySuccess({
              prisma,
              accessGrantId: grant.id,
            });

          if (!recoverySuccess.applied) {
            errLog(
              "Guest access recovery success was not applied",
              {
                reservationNumber:
                  reservation
                    .reservationNumber ?? null,
                reservationId:
                  reservation.id,
                accessGrantId: grant.id,
                recoveryAttempt:
                  recoveryClaim.attemptCount,
              }
            );

            /*
             * El resultado esperado después de
             * deactivateGrant es REVOKED.
             * Si el reset no aplicó, no seguimos
             * suponiendo que el lifecycle local
             * quedó confirmado.
             */
            continue;
          }
        } catch (recoveryCleanupError) {
          /*
           * deactivateGrant ya confirmó la
           * revocación y marcó REVOKED.
           *
           * Un fallo al limpiar los metadatos de
           * recovery no debe volver a llamar TTLock
           * ni convertir la revocación en fallo.
           */
          errLog(
            "Guest access revoked but recovery cleanup FAILED",
            {
              reservationNumber:
                reservation.reservationNumber ??
                null,
              reservationId:
                reservation.id,
              accessGrantId: grant.id,
              recoveryAttempt:
                recoveryClaim.attemptCount,
              error:
                toErrString(
                  recoveryCleanupError
                ),
            }
          );
        }

        log("Guest access revoked", {
          reservationNumber:
            reservation.reservationNumber ??
            null,
          reservationId: reservation.id,
          accessGrantId: grant.id,
          recoveryAttempt:
            recoveryClaim.attemptCount,
        });

        /*
         * Guest NFC es complementario.
         *
         * fetchDueCheckouts ya incluye la relación
         * lock, por lo que no necesitamos otra
         * consulta prisma.lock.findUnique().
         */
        try {
          const ttlockLockId =
            grant.lock?.ttlockLockId;

          if (ttlockLockId) {
            await unassignGuestNfcForReservation(
              prisma,
              {
                reservationId:
                  reservation.id,
                ttlockLockId:
                  Number(ttlockLockId),
              }
            );
          } else {
            /*
             * Conserva el comportamiento existente:
             * cerrar únicamente Guest NFC en DB
             * cuando el lock remoto no está
             * disponible.
             */
            await prisma.nfcAssignment.updateMany({
              where: {
                reservationId:
                  reservation.id,
                role:
                  NfcAssignmentRole.GUEST,
                status:
                  NfcAssignmentStatus.ACTIVE,
              },
              data: {
                status:
                  NfcAssignmentStatus.ENDED,
                lastError: null,
              },
            });

            await prisma.nfcCard.updateMany({
              where: {
                NfcAssignment: {
                  some: {
                    reservationId:
                      reservation.id,
                    role:
                      NfcAssignmentRole.GUEST,
                  },
                },
              },
              data: {
                status:
                  NfcCardStatus.AVAILABLE,
              },
            });
          }
        } catch (nfcError) {
          errLog("NFC revoke failed", {
            reservationNumber:
              reservation.reservationNumber ??
              null,
            reservationId:
              reservation.id,
            accessGrantId: grant.id,
            error: toErrString(nfcError),
          });
        }

        try {
          await sendCheckoutSms(
            prisma,
            reservation.id
          );
        } catch (checkoutSmsError) {
          errLog("Checkout SMS failed", {
            reservationNumber:
              reservation.reservationNumber ??
              null,
            reservationId:
              reservation.id,
            accessGrantId: grant.id,
            error:
              toErrString(checkoutSmsError),
          });
        }



        log("Guest checkout completed", {
          reservationNumber:
            reservation.reservationNumber ??
            null,
          reservationId:
            reservation.id,
          accessGrantId: grant.id,
        });
      } catch (checkoutError) {
        /*
         * Fallo inesperado de orquestación.
         *
         * No escribir lastError directamente aquí:
         * la política de recuperación es la única
         * propietaria de los fallos de revocación.
         */
        errLog(
          "Guest checkout orchestration FAILED",
          {
            reservationNumber:
              reservation.reservationNumber ??
              null,
            reservationId:
              reservation.id,
            accessGrantId: grant.id,
            error:
              toErrString(checkoutError),
          }
        );
      }
    }
  }
}
  
    async function revokeGuestNfcAssignmentsForReservation(params: {
  reservationId: string;
  lockIdTtlock: number;
  now: Date;
}) {
  const { reservationId, lockIdTtlock, now } = params;

  const assigns = await prisma.nfcAssignment.findMany({
    where: {
      reservationId,
      role: NfcAssignmentRole.GUEST,
      status: NfcAssignmentStatus.ACTIVE,
    },
    include: { NfcCard: true }, // ✅ mayúscula (según tu schema)
  });

  let ended = 0;

  for (const a of assigns) {
    const cardId = a.NfcCard?.ttlockCardId;
    if (!cardId) continue;

    try {
      // 1) Revocar en TTLock (vencer periodo)
      await ttlockChangeCardPeriod({
        lockId: Number(lockIdTtlock),
        cardId: Number(cardId),
        startDate: now.getTime(),
        endDate: now.getTime(),
        changeType: 2, // gateway
      });

      // 2) Prisma: ENDED + liberar card AVAILABLE en una sola transacción
      await prisma.$transaction([
        prisma.nfcAssignment.update({
          where: { id: a.id },
          data: { status: NfcAssignmentStatus.ENDED, lastError: null, endsAt: now },
        }),
        prisma.nfcCard.update({
          where: { id: a.nfcCardId },
          data: { status: NfcCardStatus.AVAILABLE },
        }),
      ]);

      ended++;
    } catch (e: any) {
      const msg = String(e?.message ?? e);

      // ⚠️ Si TTLock falló, NO liberamos tarjeta (seguridad)
      await prisma.nfcAssignment.update({
        where: { id: a.id },
        data: { lastError: `TTLOCK_REVOKE_FAILED: ${msg}` },
      });
    }
  }

  return { ok: true, count: ended };
}

// ---- Cleaning processors ----

async function processCleaningActivations(now: Date) {
  const assignments =
    await fetchDueCleaningAssignments(now);

  log("processCleaningActivations result", {
    count: assignments.length,
  });

  if (assignments.length === 0) return;

  for (const assignment of assignments) {
    try {
      const activeCleaningNfc =
        await prisma.nfcAssignment.findFirst({
          where: {
            reservationId:
              assignment.reservationId,
            role: NfcAssignmentRole.CLEANING,
            status: NfcAssignmentStatus.ACTIVE,
            startsAt: {
              lte: now,
            },
            endsAt: {
              gt: now,
            },
          },
          include: {
            NfcCard: true,
          },
          orderBy: {
            createdAt: "desc",
          },
        });

      if (!activeCleaningNfc) {
        const latestCleaningNfc =
          await prisma.nfcAssignment.findFirst({
            where: {
              reservationId:
                assignment.reservationId,
              role: NfcAssignmentRole.CLEANING,
            },
            select: {
              status: true,
              lastError: true,
              retryCount: true,
            },
            orderBy: {
              createdAt: "desc",
            },
          });

        throw new Error(
          latestCleaningNfc
            ? `CLEANING_NFC_NOT_ACTIVE:status=${latestCleaningNfc.status};retryCount=${latestCleaningNfc.retryCount};error=${latestCleaningNfc.lastError ?? "none"}`
            : "CLEANING_NFC_ASSIGNMENT_NOT_FOUND"
        );
      }

      const claimed =
        await prisma.staffAssignment.updateMany({
          where: {
            id: assignment.id,
            status:
              StaffAssignmentStatus.SCHEDULED,
          },
          data: {
            status: StaffAssignmentStatus.ACTIVE,
            lastError: null,
          },
        });

      if (claimed.count === 0) {
        continue;
      }

      const grant =
        await ensureStaffGrantForAssignment(
          assignment
        );

      const activatedGrant =
        await prisma.accessGrant.updateMany({
          where: {
            id: grant.id,
            status: AccessStatus.PENDING,
          },
          data: {
            status: AccessStatus.ACTIVE,
            ttlockRefId: String(
              activeCleaningNfc.NfcCard
                .ttlockCardId
            ),
            lastError: null,
          },
        });

      if (activatedGrant.count === 0) {
        const currentGrant =
          await prisma.accessGrant.findUnique({
            where: {
              id: grant.id,
            },
            select: {
              status: true,
            },
          });

        if (
          currentGrant?.status !==
          AccessStatus.ACTIVE
        ) {
          throw new Error(
            `CLEANING_ACCESS_GRANT_NOT_ACTIVATABLE:${currentGrant?.status ?? "NOT_FOUND"}`
          );
        }
      }



      log("Cleaning assignment ACTIVE", {
        reservationNumber:
          assignment.reservation
            ?.reservationNumber ?? null,
        reservationId:
          assignment.reservationId,
        staffAssignmentId: assignment.id,
        accessGrantId: grant.id,
        nfcAssignmentId:
          activeCleaningNfc.id,
        nfcCardLabel:
          activeCleaningNfc.NfcCard?.label ??
          null,
      });
    } catch (error) {
      const message = toErrString(error);

      await prisma.staffAssignment.update({
        where: {
          id: assignment.id,
        },
        data: {
          status: StaffAssignmentStatus.FAILED,
          lastError: message,
          retryCount: {
            increment: 1,
          },
        },
      });

      errLog("Cleaning activation FAILED", {
        reservationNumber:
          assignment.reservation
            ?.reservationNumber ?? null,
        reservationId:
          assignment.reservationId,
        staffAssignmentId: assignment.id,
        error: message,
      });
    }
  }
}
async function processCleaningEnds(now: Date) {
  const assignments = await fetchDueCleaningEnds(now);
  log('processCleaningEnds result', { count: assignments.length });

  if (assignments.length === 0) return;

  for (const a of assignments) {
    const grant = a.accessGrant;
    if (!grant) continue;

    try {
      // Guard-rail: solo si grant sigue ACTIVE
      const locked = await prisma.accessGrant.updateMany({
        where: { id: grant.id, status: AccessStatus.ACTIVE },
        data: { lastError: null },
      });

      if (locked.count === 0) {
        await prisma.staffAssignment.update({
          where: { id: a.id },
          data: { status: StaffAssignmentStatus.COMPLETED, lastError: null },
        });
        continue;
      }

      await revokeStaffAccess(a, grant);

      await prisma.accessGrant.update({
        where: { id: grant.id },
        data: { status: AccessStatus.REVOKED, lastError: null },
      });

      await prisma.staffAssignment.update({
        where: { id: a.id },
        data: { status: StaffAssignmentStatus.COMPLETED, lastError: null },
      });



      log(`Cleaning COMPLETED assignment ${a.id} -> revoked grant ${grant.id}`);
    } catch (e) {
      const msg = toErrString(e);

      await prisma.accessGrant.update({
        where: { id: grant.id },
        data: { status: AccessStatus.FAILED, lastError: msg },
      });

      await prisma.staffAssignment.update({
        where: { id: a.id },
        data: {
          status: StaffAssignmentStatus.FAILED,
          lastError: msg,
          retryCount: { increment: 1 },
        },
      });

      errLog(`Cleaning end FAILED assignment ${a.id} -> ${msg}`);
    }
  }
}

// Legacy mismatch recovery is bounded; normal provisioning and resync cadence
// are unchanged. Never create a new code or resend guest communications here.
const legacyPasscodeRetryNotBefore = new Map<string, number>();
async function processPasscodeResyncs(now: Date) {
  for (const [id, retryAt] of legacyPasscodeRetryNotBefore) if (retryAt <= +now) legacyPasscodeRetryNotBefore.delete(id);
  let legacyRecoveryCount = 0;
  const grants = await prisma.accessGrant.findMany({
    where: {
      type: AccessGrantType.GUEST,
      method: AccessMethod.PASSCODE_TIMEBOUND,

      status: {
        in: [AccessStatus.ACTIVE, AccessStatus.PENDING],
      },

      ttlockKeyboardPwdId: {
        not: null,
      },

      reservation: {
        status: "ACTIVE",
      },
    },

    include: {
      reservation: true,
      lock: true,
      secureAccessCode: { select: { id: true, accessCodeHash: true, accessCodeEnc: true, lockId: true,
        method: true, keyboardPwdId: true, startDate: true, endDate: true, expiresAt: true } },
    },

    take: 50,
  });

  if (grants.length === 0) return;

  for (const g of grants) {
    if (!g.reservation) {
      errLog("Passcode resync skipped: reservation missing", { accessGrantId: g.id });
      continue;
    }
    try {
      const desiredStart = new Date(
        g.reservation.checkIn
      );

      const desiredEnd = new Date(
        g.reservation.checkOut
      );

const lastAppliedStart = g.desiredStartsAt;
const lastAppliedEnd = g.desiredEndsAt;

const grantAlreadyMatchesReservation =
  g.startsAt.getTime() === desiredStart.getTime() &&
  g.endsAt.getTime() === desiredEnd.getTime();

const legacyCodeWindow = staleProgrammedGuestCodeWindow({
  grant: g, code: g.secureAccessCode, ttlockLockId: g.lock.ttlockLockId,
  next: { startsAt: desiredStart, endsAt: desiredEnd }, now,
});
if (legacyCodeWindow) {
  if (legacyRecoveryCount >= 4 || legacyPasscodeRetryNotBefore.has(g.id)) continue;
  legacyRecoveryCount++;
  legacyPasscodeRetryNotBefore.set(g.id, +now + 5 * 60_000);
  const ttlockLockId = Number(g.lock.ttlockLockId);
  const accessToken = await getDeviceHealthAccessTokenForTtlockLock(ttlockLockId);
  const inventory = await ttlockListPasscodes({ lockId: ttlockLockId, accessToken });
  assertConfirmedLegacyCodeWindow({ code: legacyCodeWindow,
    next: { startsAt: desiredStart, endsAt: desiredEnd }, inventory });
  await persistConfirmedGuestPasscodeWindow(prisma, {
    reservationId: g.reservation.id, accessGrantId: g.id, lockId: g.lockId,
    ttlockLockId, keyboardPwdId: g.ttlockKeyboardPwdId!, grantStatus: g.status,
    previous: { startsAt: g.startsAt, endsAt: g.endsAt }, previousCode: legacyCodeWindow,
    next: { startsAt: desiredStart, endsAt: desiredEnd }, now: new Date(), legacyCodeWindow,
  });
  legacyPasscodeRetryNotBefore.delete(g.id);
  console.log("[PASSCODE_RESYNC][METADATA_RECOVERED]", { grantId: g.id });
  continue;
}
if (!lastAppliedStart || !lastAppliedEnd) {
  if (grantAlreadyMatchesReservation) {
    await prisma.accessGrant.update({
      where: { id: g.id },
      data: {
        desiredStartsAt: desiredStart,
        desiredEndsAt: desiredEnd,
        lastAppliedAt: new Date(),
        lastError: null,
      },
    });

    console.log("[PASSCODE_RESYNC][BASELINE_SET]", {
      grantId: g.id,
      keyboardPwdId: g.ttlockKeyboardPwdId,
    });

    continue;
  }
}

const needsUpdate =
  !grantAlreadyMatchesReservation ||
  !lastAppliedStart ||
  !lastAppliedEnd ||
  lastAppliedStart.getTime() !== desiredStart.getTime() ||
  lastAppliedEnd.getTime() !== desiredEnd.getTime();

if (!needsUpdate) continue;
      const lock = await prisma.lock.findUnique({
  where: {
    id: g.lockId,
  },
  select: {
    ttlockLockId: true,
  },
});

const ttlockLockId = lock?.ttlockLockId;

if (!ttlockLockId) {
  console.log("[PASSCODE_RESYNC][NO_LOCK]", {
    grantId: g.id,
    lockId: g.lockId,
  });

  continue;
}

      console.log(
        "[PASSCODE_RESYNC][RUN]",
        {
          grantId: g.id,
          keyboardPwdId:
            g.ttlockKeyboardPwdId,
          oldStart:
            g.startsAt.toISOString(),
          oldEnd:
            g.endsAt.toISOString(),
          newStart:
            desiredStart.toISOString(),
          newEnd:
            desiredEnd.toISOString(),
        }
      );
   
      if (desiredEnd <= desiredStart || !g.ttlockKeyboardPwdId) throw new Error("PASSCODE_RESYNC_ACK_INVALID_WINDOW");
      const stillCurrent = await prisma.accessGrant.findFirst({
        where: { id: g.id, reservationId: g.reservation.id, lockId: g.lockId, status: g.status,
          ttlockKeyboardPwdId: g.ttlockKeyboardPwdId, startsAt: g.startsAt, endsAt: g.endsAt,
          lock: { is: { ttlockLockId: Number(ttlockLockId) } },
          reservation: { is: { status: "ACTIVE", checkIn: desiredStart, checkOut: desiredEnd } } },
        select: { id: true },
      });
      if (!stillCurrent || ttlockLockId !== g.lock.ttlockLockId) continue;
      const response = await ttlockChangePasscode({
        lockId: Number(ttlockLockId),
        keyboardPwdId: Number(
          g.ttlockKeyboardPwdId
        ),
        startDate:
           desiredStart.getTime(),
        endDate:
           desiredEnd.getTime(),
      });

      assertConfirmedPasscodeChange(response);
      await persistConfirmedGuestPasscodeWindow(prisma, {
        reservationId: g.reservation.id, accessGrantId: g.id, lockId: g.lockId,
        ttlockLockId: Number(ttlockLockId), keyboardPwdId: g.ttlockKeyboardPwdId,
        grantStatus: g.status, previous: { startsAt: g.startsAt, endsAt: g.endsAt },
        previousCode: g.secureAccessCode, next: { startsAt: desiredStart, endsAt: desiredEnd },
        now: new Date(),
      });
      console.log(
        "[PASSCODE_RESYNC][OK]",
        {
          grantId: g.id,
        }
      );
    } catch (e: any) {
      const msg = toErrString(e);

      console.error(
        "[PASSCODE_RESYNC][FAILED]",
        {
          grantId: g.id,
          err: msg,
        }
      );

      await prisma.accessGrant.updateMany({
        where: { id: g.id, reservationId: g.reservation.id, lockId: g.lockId,
          status: g.status, ttlockKeyboardPwdId: g.ttlockKeyboardPwdId,
          startsAt: g.startsAt, endsAt: g.endsAt,
          desiredStartsAt: g.desiredStartsAt, desiredEndsAt: g.desiredEndsAt, lastError: g.lastError, lastAppliedAt: g.lastAppliedAt,
          reservation: { is: { status: "ACTIVE", checkIn: g.reservation.checkIn, checkOut: g.reservation.checkOut } } },
        data: { lastError: msg },
      });
    }
  }
}

// ====== LOOP ======
let shuttingDown = false;
let tickRunning = false;
let cleaningRecoveryRunning = false;
let manualPaymentRecoveryRunning = false;
let lastManualPaymentRecoveryAt = 0;
let lastGuestAccessAdmissionSafetyAt = 0;
let lastGuestAccessAmbiguityE15At = 0;
let lastPinAIConnectBillingAt = 0;

async function tick() {
  if (shuttingDown) return;

  if (tickRunning) {
    log("Tick skipped because the previous cycle is still running");
    return;
  }

  tickRunning = true;

  try {
    const now = new Date();

    // Only enabled after the additive payment tables exist. Keep this separate
    // from new-link creation so paid bookings still finish if issuance is paused.
    if (process.env.MANUAL_STRIPE_PAYMENT_RECOVERY_ENABLED === "true" &&
        !manualPaymentRecoveryRunning && now.getTime() - lastManualPaymentRecoveryAt >= 60_000) {
      manualPaymentRecoveryRunning = true;
      lastManualPaymentRecoveryAt = now.getTime();
      void import("../services/manual-reservation-payment.activation")
        .then(async m => {
          const { default: stripe } = await import("../billing/stripe.js");
          const { reconcilePendingManualPayments } = await import("../services/manual-reservation-payment.stripe");
          const { canonicalManualPaymentPorts } = await import("../services/manual-reservation-payment.canonical");
          const { manualStripeLiveMode } = await import("../services/manual-reservation-payment.runtime");
          // A missing webhook never substitutes for provider evidence.
          try {
            const reconciliation = await reconcilePendingManualPayments({
              db: prisma as unknown as import("../services/manual-reservation-payment.store").DB,
              ports: canonicalManualPaymentPorts, stripe, live: manualStripeLiveMode(), now, limit: 10,
            });
            if (reconciliation.checked || reconciliation.unissuedClosed) log("manual payment status recovery", reconciliation);
          } catch { errLog("manual payment status recovery failed"); }
          try {
            const {recoverManualReductionRefunds,recoverNoRefundReductionOperations}=await import("../services/manual-reservation-reduction-refund");
            const reduction=await recoverManualReductionRefunds(prisma,stripe,10);
            if(reduction.checked)log("manual payment date reduction recovery",reduction);
            const noRefund=await recoverNoRefundReductionOperations(prisma,10);
            if(noRefund.checked)log("manual no-refund date change recovery",noRefund);
          }catch{errLog("manual payment date reduction recovery failed");}
          try {
            const { reconcileCommittedManualCancellationRefunds }=await import("../services/manual-reservation-payment-refund");
            const refundResult=await reconcileCommittedManualCancellationRefunds(prisma,stripe,10);
            if(refundResult.checked)log("manual payment refund recovery",refundResult);
          } catch {errLog("manual payment refund recovery failed");}
          try {
            const { recoverPendingManualStripeCancellationOperations }=await import("../services/manual-reservation-payment-cancellation-runtime");
            const cancellationResult=await recoverPendingManualStripeCancellationOperations(prisma,10);
            if(cancellationResult.checked)log("manual payment cancellation recovery",cancellationResult);
          } catch {errLog("manual payment cancellation recovery failed");}
          try {
            const {reconcileReservation}=await import("../services/reservation.reconcile.service");
            const dates=await m.processPendingManualPaidDateChanges(prisma,reconcileReservation,10);
            if(dates.checked)log("manual payment date change recovery",dates);
          } catch {errLog("manual payment date change recovery failed");}
          const result = await m.processPendingManualPaidActivations(prisma,
            m.createCanonicalActivationPorts(prisma, "https://api.pin-ngo.com/"), 10);
          if (result.attempted) log("manual payment activation recovery", result);
        })
        .catch(() => errLog("manual payment activation recovery failed"))
        .finally(() => { manualPaymentRecoveryRunning = false; });
    }

    // Gateway recovery must not delay guest check-ins/check-outs in this tick.
    // One background batch at a time; the durable NFC claim owns each command.
    if (!cleaningRecoveryRunning) {
      cleaningRecoveryRunning = true;
      void processCleaningIssueRecoveries(prisma, now)
        .catch(e => errLog("cleaning issue recovery crashed:", toErrString(e)))
        .finally(() => { cleaningRecoveryRunning = false; });
    }

    if (now.getTime() - lastPinAIConnectBillingAt >= 60_000) {
      lastPinAIConnectBillingAt = now.getTime();
      try {
        const { default: stripe } = await import("../billing/stripe.js");
        // Existing charged obligations remain reversible after rollout disablement.
        const hybrid = await runHybridFeeCycle(prisma, createHybridFeeStripeProvider(stripe), process.env, now);
        const legacy = process.env.PIN_AI_HYBRID_BILLING_ENABLED !== "true" && process.env.PIN_AI_CONNECT_DEBIT_ENABLED === "true"
          ? await runPinAIConnectBillingCycle(prisma, createPinAIConnectStripeProvider(stripe), process.env, now)
          : { recorded: 0, attempted: 0, failures: 0 };
        const result = { recorded: legacy.recorded, attempted: legacy.attempted + hybrid.attempted,
          failures: legacy.failures + hybrid.failures };
        if (result.recorded || result.attempted || result.failures) log("pin-ai-connect-billing", result);
      } catch {
        log("pin-ai-connect-billing: cycle failed; pending fees will retry");
      }
    }

    if (shouldRunCleaningFollowupClaimCycle({
      nowMs: now.getTime(),
      lastRunAtMs: cleaningFollowupLastRunAtMs,
    })) {
      cleaningFollowupLastRunAtMs = now.getTime();
      try {
        const deliveryReconciliation = await reconcileCleaningFollowupDeliveryEvidence(prisma, now);
        if (deliveryReconciliation.reconciled > 0) {
          log("cleaning-followup-delivery-reconciliation", deliveryReconciliation);
        }
        const cleaningFollowupResults = await runCleaningFollowupClaimCycle({
          repository: createCleaningFollowupCycleRepository(prisma),
          receipts: createCleaningFollowupReceiptStore(prisma),
          now,
        });
        const newlyClaimedCleanerReceipts = cleaningFollowupResults.filter(
          (item) =>
            item.claim === "CLAIMED" &&
            item.receiptId &&
            (item.decision === "START_REMINDER_DUE" ||
              item.decision === "COMPLETION_REMINDER_DUE")
        );
        for (const item of newlyClaimedCleanerReceipts) {
          await deliverClaimedCleanerFollowup(prisma, item.receiptId!);
        }
        const newlyClaimedHostAttention = cleaningFollowupResults.filter(
          (item) =>
            item.claim === "CLAIMED" &&
            item.receiptId &&
            item.decision === "HOST_ATTENTION_DUE"
        );
        for (const item of newlyClaimedHostAttention) {
          await persistCleaningHostAttention({
            prisma,
            cleaningWorkId: item.cleaningWorkId,
            occurredAt: now,
          });
          await queueCleaningHostAttentionNotice(prisma, item.cleaningWorkId);
          await deliverCleaningHostAttentionNotice(prisma, item.cleaningWorkId);
        }
        if (cleaningFollowupResults.length > 0) {
          log("cleaning-followup-claims", {
            evaluated: cleaningFollowupResults.length,
            claimed: cleaningFollowupResults.filter((item) => item.claim === "CLAIMED").length,
            cleanerDeliveriesAttempted: newlyClaimedCleanerReceipts.length,
            hostAttentionProjected: newlyClaimedHostAttention.length,
          });
        }
      } catch (e) {
        errLog("cleaning-followup-claims crashed:", toErrString(e));
      }
    }

    log("tick", {
      now: now.toISOString(),
    });

    try {
      await processPasscodeResyncs(now);
    } catch (e) {
      errLog(
        "processPasscodeResyncs crashed:",
        toErrString(e)
      );
    }

     try {
      await processGuestAccessReleaseRepairs(
        now
      );
    } catch (e) {
      errLog(
        "processGuestAccessReleaseRepairs crashed:",
        toErrString(e)
      );
    }

    if (
      GUEST_ACCESS_ADMISSION_E14_CONFIG.enabled &&
      now.getTime() -
        lastGuestAccessAdmissionSafetyAt >=
      GUEST_ACCESS_ADMISSION_SAFETY_INTERVAL_MS
    ) {
      // Bound retries even when the read-only safety cycle itself fails.
      // A transient database error must not create a new 10-second hot loop.
      lastGuestAccessAdmissionSafetyAt =
        now.getTime();

      try {
        const safetyResult =
          await runGuestAccessAdmissionSafetyCycle(
            prisma,
            {
              now,
              e15Enabled:
                GUEST_ACCESS_AMBIGUITY_E15_CONFIG.enabled,
            }
          );

        if (
          safetyResult.operationalIssueWrites > 0 ||
          safetyResult.staleFenceRecovery.scanned > 0 ||
          safetyResult.failed > 0
        ) {
          log(
            "guest-access-admission-safety-e14",
            safetyResult
          );
        }
      } catch (e) {
        errLog(
          "guest-access-admission-safety-e14 crashed:",
          toErrString(e)
        );
      }
    }

    try {
      await runPrecheckinCanary(prisma, GUEST_JOURNEY_COMMUNICATIONS_OWNER_CONFIG, now);
    } catch (error) {
      errLog("Pre-checkin canary cycle failed", toErrString(error));
    }
    try {
      await processPreCheckinMessages(now);
    } catch (e) {
      errLog("Pre-check-in scan failed", toErrString(e));
    }
    try {
      await runDirectPrecheckinOwner(prisma,GUEST_JOURNEY_COMMUNICATIONS_OWNER_CONFIG,now);
    } catch (error) {
      errLog("APMS Direct pre-check-in owner failed",toErrString(error));
    }
    try {
      await processCheckins(now);
      await advanceScheduledArrivals(now);
    } catch (e) {
      errLog(
        "runCheckins crashed:",
        toErrString(e)
      );
    }
    try {
      await processAirbnbCommunications(prisma, process.env, now);
    } catch {
      errLog("Airbnb communication scan failed");
    }
    // Only active when explicitly configured; reads all eligible Channex
    // reservations without requiring an email/phone contact.
    try {
      const ota = await processOtaOperationalCommunications(prisma, process.env, now);
      if (ota.candidates > 0 || ota.blocked > 0) {
        log("OTA operational Channex dispatch", ota);
      }
    } catch {
      errLog("OTA operational Channex scan failed; durable receipts retained");
    }
    try {
      const result = await retryPendingNfcSync(
        prisma,
        now
      );

      if (
        result.scheduled > 0 ||
        result.retried > 0 ||
        result.activated > 0 ||
        result.failed > 0
      ) {
        log("nfc-provisioning", result);
      }
    } catch (e) {
      errLog(
        "nfc-provisioning crashed:",
        toErrString(e)
      );
    }

        try {
          await processGuestVerificationReminders(
            now
          );
        } catch (e) {
          errLog(
            "processGuestVerificationReminders crashed:",
            toErrString(e)
          );
        }

    try {
      await processCheckouts(now);
    } catch (e) {
      errLog(
        "runCheckouts crashed:",
        toErrString(e)
      );
    }

    try {
      const result = await expireGuestNfcAssignments(
        prisma,
        now
      );

      if (result.count > 0) {
        log(
          "processGuestEnds (NFC) result",
          result
        );
      }
    } catch (e) {
      errLog(
        "processGuestEnds (NFC) crashed",
        {
          err: toErrString(e),
        }
      );
    }

    try {
      const result =
        await expireCleaningNfcAssignments(
          prisma,
          now
        );

      if (result.count > 0) {
        log(
          "processCleaningEnds (NFC) result",
          result
        );
      }
    } catch (e) {
      errLog(
        "processCleaningEnds (NFC) crashed",
        {
          err: toErrString(e),
        }
      );
    }

    try {
      const result =
        await processPendingCleaningConfirmations(
          prisma,
          now
        );

      if (result.sent > 0) {
        log(
          "processPendingCleaningConfirmations result",
          result
        );
      }
    } catch (e) {
      errLog(
        "processPendingCleaningConfirmations crashed",
        {
          err: toErrString(e),
        }
      );
    }

    // Limpieza (STAFF) corre en su propio carril.
    try {
      await processCleaningActivations(now);
    } catch (e) {
      errLog(
        "runCleaningActivations crashed:",
        toErrString(e)
      );
    }

    try {
      await processCleaningEnds(now);
    } catch (e) {
      errLog(
        "runCleaningEnds crashed:",
        toErrString(e)
      );
    }

    // E13: every E2-E10 stage shares one durable heartbeat/preflight truth.
    // Any invalid configuration, missing runtime record, or scope failure
    // blocks only the enterprise APMS block; legacy reservation work above
    // continues unchanged.
    let guestJourneyRuntimeAllowed = false;

    if (guestJourneyRuntimeContext) {
      try {
        const runtimeResult =
          await evaluateGuestJourneyRuntimeTick(
            prisma,
            guestJourneyRuntimeContext,
            { now }
          );

        guestJourneyRuntimeAllowed =
          runtimeResult.allowed;

        log(
          "guest-journey-runtime-truth",
          {
            status: runtimeResult.status,
            preflightStatus:
              runtimeResult.preflightStatus,
            profile:
              GUEST_JOURNEY_ACTIVATION_CONTROL_PLANE_CONFIG.profile,
            enabledStageCount:
              GUEST_JOURNEY_ACTIVATION_CONTROL_PLANE_CONFIG.enabledStages.length,
            statePersisted:
              runtimeResult.statePersisted,
            errorCode:
              runtimeResult.error?.code ?? null,
          }
        );
      } catch (e) {
        guestJourneyRuntimeAllowed = false;
        errLog(
          "guest-journey-runtime-truth blocked APMS stages:",
          toErrString(e)
        );
      }
    } else {
      errLog(
        "guest-journey-runtime-truth unavailable; APMS stages remain fail-closed"
      );
    }

    if (guestJourneyRuntimeAllowed) {
      if (GUEST_JOURNEY_SHADOW_CONFIG.enabled) {
        try {
          const shadowMetrics =
            await runGuestJourneyShadowCycle(
              prisma,
              GUEST_JOURNEY_SHADOW_CONFIG,
              {
                now,
                cursor:
                  guestJourneyShadowCursor,
              }
            );

          guestJourneyShadowCursor =
            shadowMetrics.nextCursor;
          log(
            "guest-journey-shadow",
            shadowMetrics
          );
        } catch (e) {
          errLog(
            "guest-journey-shadow crashed:",
            toErrString(e)
          );
        }
      }

      if (
        GUEST_JOURNEY_INTERNAL_RECONCILE_CONFIG
          .enabled
      ) {
        try {
          const reconcileMetrics =
            await runGuestJourneyEngineCycle(
              prisma,
              GUEST_JOURNEY_INTERNAL_RECONCILE_CONFIG,
              {
                now,
                cursor:
                  guestJourneyInternalReconcileCursor,
              }
            );

          guestJourneyInternalReconcileCursor =
            reconcileMetrics.nextCursor;
          log(
            "guest-journey-internal-reconcile",
            reconcileMetrics
          );
        } catch (e) {
          errLog(
            "guest-journey-internal-reconcile crashed:",
            toErrString(e)
          );
        }
      }

      if (
        GUEST_JOURNEY_COORDINATION_CONFIG
          .enabled
      ) {
        try {
          const coordinationMetrics =
            await runGuestJourneyCoordinationCycle(
              prisma,
              GUEST_JOURNEY_COORDINATION_CONFIG,
              {
                now,
                cursor:
                  guestJourneyCoordinationCursor,
              }
            );

          guestJourneyCoordinationCursor =
            coordinationMetrics.nextCursor;
          log(
            "guest-journey-coordination-intents",
            coordinationMetrics
          );
        } catch (e) {
          errLog(
            "guest-journey-coordination-intents crashed:",
            toErrString(e)
          );
        }
      }

      if (
        GUEST_JOURNEY_OWNER_RUNTIME_CONFIG
          .enabled
      ) {
        try {
          const ownerRuntimeMetrics =
            await runGuestJourneyOwnerRuntimeCycle(
              prisma,
              GUEST_JOURNEY_OWNER_RUNTIME_CONFIG,
              { now }
            );

          log(
            "guest-journey-owner-runtime",
            ownerRuntimeMetrics
          );
        } catch (e) {
          errLog(
            "guest-journey-owner-runtime crashed:",
            toErrString(e)
          );
        }
      }

      if (
        GUEST_JOURNEY_MISSION_CONTROL_CONFIG
          .enabled
      ) {
        try {
          const missionControlMetrics =
            await runGuestJourneyMissionControlCycle(
              prisma,
              GUEST_JOURNEY_MISSION_CONTROL_CONFIG,
              GUEST_JOURNEY_OWNER_RUNTIME_CONFIG,
              {
                now,
                cursor:
                  guestJourneyMissionControlCursor,
              }
            );

          guestJourneyMissionControlCursor =
            missionControlMetrics.nextCursor;
          log(
            "guest-journey-mission-control-bridge",
            missionControlMetrics
          );
        } catch (e) {
          errLog(
            "guest-journey-mission-control-bridge crashed:",
            toErrString(e)
          );
        }
      }

      if (
        GUEST_JOURNEY_COMMUNICATIONS_OWNER_CONFIG
          .enabled
      ) {
        try {
          const communicationsMetrics =
            await runGuestJourneyCommunicationsOwnerCycle(
              prisma,
              GUEST_JOURNEY_COMMUNICATIONS_OWNER_CONFIG,
              { now }
            );

          log(
            "guest-journey-communications-owner",
            communicationsMetrics
          );
        } catch (e) {
          errLog(
            "guest-journey-communications-owner crashed:",
            toErrString(e)
          );
        }
      }

      if (
        GUEST_JOURNEY_ACCESS_OWNER_CONFIG.enabled
      ) {
        try {
          const accessOwnerMetrics =
            await runGuestJourneyAccessOwnerCycle(
              prisma,
              GUEST_JOURNEY_ACCESS_OWNER_CONFIG,
              {
                now,
                e15Enabled:
                  GUEST_ACCESS_AMBIGUITY_E15_CONFIG.enabled,
              }
            );

          log(
            "guest-journey-access-owner",
            accessOwnerMetrics
          );
        } catch (e) {
          errLog(
            "guest-journey-access-owner crashed:",
            toErrString(e)
          );
        }
      }

      if (
        GUEST_ACCESS_AMBIGUITY_E15_CONFIG.enabled &&
        now.getTime() - lastGuestAccessAmbiguityE15At >=
          GUEST_ACCESS_AMBIGUITY_E15_CONFIG.intervalMs
      ) {
        lastGuestAccessAmbiguityE15At = now.getTime();
        try {
          const e15Metrics =
            await runGuestAccessAmbiguityReconciliationCycle(
              prisma,
              {
                config: GUEST_ACCESS_AMBIGUITY_E15_CONFIG,
                scope: {
                  organizationIds:
                    GUEST_JOURNEY_ACCESS_OWNER_CONFIG.organizationIds,
                  propertyIds:
                    GUEST_JOURNEY_ACCESS_OWNER_CONFIG.propertyIds,
                },
                e14Enabled:
                  GUEST_ACCESS_ADMISSION_E14_CONFIG.enabled,
                accessOwnerEnabled:
                  GUEST_JOURNEY_ACCESS_OWNER_CONFIG.enabled,
                now,
              }
            );

          log(
            "guest-access-ambiguity-reconciliation-e15",
            e15Metrics
          );
        } catch (e) {
          errLog(
            "guest-access-ambiguity-reconciliation-e15 crashed:",
            toErrString(e)
          );
        }
      }

      if (
        GUEST_JOURNEY_FINANCIAL_OWNER_CONFIG.enabled
      ) {
        try {
          const financialOwnerMetrics =
            await runGuestJourneyFinancialOwnerCycle(
              prisma,
              GUEST_JOURNEY_FINANCIAL_OWNER_CONFIG,
              { now }
            );

          log(
            "guest-journey-financial-owner",
            financialOwnerMetrics
          );
        } catch (e) {
          errLog(
            "guest-journey-financial-owner crashed:",
            toErrString(e)
          );
        }
      }

      if (
        GUEST_JOURNEY_COMPLIANCE_OWNER_CONFIG.enabled
      ) {
        try {
          const complianceOwnerMetrics =
            await runGuestJourneyComplianceOwnerCycle(
              prisma,
              GUEST_JOURNEY_COMPLIANCE_OWNER_CONFIG,
              { now }
            );

          log(
            "guest-journey-compliance-owner",
            complianceOwnerMetrics
          );
        } catch (e) {
          errLog(
            "guest-journey-compliance-owner crashed:",
            toErrString(e)
          );
        }
      }
    }
  } finally {
    tickRunning = false;
  }
}

async function start() {
  guestJourneyRuntimeContext =
    await initializeGuestJourneyRuntimeState(
      prisma,
      process.env
    );
  applyGuestJourneyActivationConfig(
    guestJourneyRuntimeContext.config
  );

  log(
    `Starting. poll=${POLL_MS}ms batch=${BATCH_SIZE} allow_unpaid=${ALLOW_UNPAID ? 'yes' : 'no'}`
  );
  log(
    `SMS flags: guest=${GUEST_SMS_ENABLED ? 'on' : 'off'} cleaning_routine=off`
  );
  log("Guest Journey E11-E13 activation", {
    version:
      GUEST_JOURNEY_ACTIVATION_CONTROL_PLANE_CONFIG.version,
    profile:
      GUEST_JOURNEY_ACTIVATION_CONTROL_PLANE_CONFIG.profile,
    enabledStages:
      GUEST_JOURNEY_ACTIVATION_CONTROL_PLANE_CONFIG.enabledStages,
    organizationScopeCount:
      guestJourneyRuntimeContext.snapshot.organizationScopeCount,
    propertyScopeCount:
      guestJourneyRuntimeContext.snapshot.propertyScopeCount,
    configurationValid:
      guestJourneyRuntimeContext.configurationValid,
    runtimeStatePersisted:
      Boolean(guestJourneyRuntimeContext.stateId),
  });
  log(
    `Guest Journey shadow: ${
      GUEST_JOURNEY_SHADOW_CONFIG.enabled
        ? "on"
        : "off"
    }`
  );
  log(
    `Guest Journey internal reconcile: ${
      GUEST_JOURNEY_INTERNAL_RECONCILE_CONFIG
        .enabled
        ? "on"
        : "off"
    }`
  );
  log(
    `Guest Journey coordination intents: ${
      GUEST_JOURNEY_COORDINATION_CONFIG
        .enabled
        ? "on"
        : "off"
    }`
  );
  log(
    `Guest Journey owner runtime: ${
      GUEST_JOURNEY_OWNER_RUNTIME_CONFIG
        .enabled
        ? "on"
        : "off"
    }`
  );
  log(
    `Guest Journey Mission Control bridge: ${
      GUEST_JOURNEY_MISSION_CONTROL_CONFIG
        .enabled
        ? "on"
        : "off"
    }`
  );
  log(
    `Guest Journey communications owner: ${
      GUEST_JOURNEY_COMMUNICATIONS_OWNER_CONFIG.enabled
        ? "on"
        : "off"
    }`
  );
  log(
    `Guest Journey access owner: ${
      GUEST_JOURNEY_ACCESS_OWNER_CONFIG.enabled
        ? "on"
        : "off"
    }`
  );
  log(
    `Guest Journey financial owner: ${
      GUEST_JOURNEY_FINANCIAL_OWNER_CONFIG.enabled
        ? "on"
        : "off"
    }`
  );
  log(
    `Guest Journey compliance owner: ${
      GUEST_JOURNEY_COMPLIANCE_OWNER_CONFIG.enabled
        ? "on"
        : "off"
    }`
  );


  // Primer tick inmediato
  await tick();

  const interval = setInterval(() => void tick(), POLL_MS);

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;

    log(`Received ${signal}. Shutting down...`);
    clearInterval(interval);

    try {
      await prisma.$disconnect();
      log("Disconnected Prisma. Bye.");
    } catch (e) {
      errLog("Error on disconnect:", toErrString(e));
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

void start().catch((e) => {
  errLog('Fatal start error:', toErrString(e));
  process.exit(1);
});
