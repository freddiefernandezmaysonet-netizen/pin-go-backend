import assert from "node:assert/strict";
import test from "node:test";

import { ReservationStatus, type PrismaClient } from "@prisma/client";

import { executeGuestJourneyCommunicationDeliveryAdapter } from "./guest-journey-communications-delivery-adapter.service";
import type { ClaimedCommunicationIntent } from "./guest-journey-communications-owner-runtime.service";

const now = new Date("2026-08-23T04:30:00.000Z");

function claim(
  payload: Record<string, unknown>,
  intentType: ClaimedCommunicationIntent["intentType"] = "REQUEST_COMMUNICATION_RETRY"
): ClaimedCommunicationIntent {
  return {
    intentId: "intent-1",
    intentKey: "intent-key-1",
    reservationId: "reservation-1",
    journeyId: "journey-1",
    organizationId: "org-1",
    propertyId: "property-1",
    targetEngine: "COMMUNICATIONS",
    intentType,
    expectedOutcomeCode: "COMMUNICATION_DELIVERY_FINAL",
    payload,
    inputEvidenceFingerprint: "input-fingerprint",
    attemptNumber: 1,
    leaseToken: "lease-token",
    leaseExpiresAt: new Date(now.getTime() + 60_000),
  };
}

function fakePrisma(input: {
  message?: Record<string, any>;
  reservation?: Record<string, any> | null;
  reservationSequence?: Array<Record<string, any> | null>;
}) {
  const message = {
    id: "message-1",
    reservationId: "reservation-1",
    propertyId: "property-1",
    organizationId: "org-1",
    communicationType: "PRECHECKIN",
    channel: "sms",
    status: "FAILED",
    retryCount: 0,
    to: "+17875550101",
    body: "Existing canonical body",
    providerMessageId: null as string | null,
    providerAccountKey: null as string | null,
    deliveredAt: null as Date | null,
    error: "provider failed",
    ...input.message,
  };
  const reservation = input.reservation === null ? null : {
    status: ReservationStatus.ACTIVE,
    guestEmail: "guest@example.com",
    guestPhone: "+17875550101",
    checkIn: new Date("2026-08-24T20:00:00.000Z"),
    checkOut: new Date("2026-08-27T15:00:00.000Z"),
    cancelledAt: null,
    ...input.reservation,
  };
  const updates: Array<any> = [];
  let reservationReads = 0;
  const prisma = {
    reservation: {
      findFirst: async () => {
        if (!input.reservationSequence) return reservation;
        const value = input.reservationSequence[
          Math.min(reservationReads, input.reservationSequence.length - 1)
        ];
        reservationReads += 1;
        return value;
      },
    },
    messageLog: {
      findFirst: async () => message,
      updateMany: async (args: any) => {
        updates.push(args);
        if (args.where.status !== undefined && args.where.status !== message.status) {
          return { count: 0 };
        }
        if (args.where.providerMessageId !== undefined && args.where.providerMessageId !== message.providerMessageId) {
          return { count: 0 };
        }
        if (args.data.status) message.status = args.data.status;
        if (args.data.providerMessageId !== undefined) {
          message.providerMessageId = args.data.providerMessageId;
        }
        if (args.data.providerAccountKey !== undefined) message.providerAccountKey = args.data.providerAccountKey;
        if (args.data.error !== undefined) message.error = args.data.error;
        if (args.data.retryCount?.increment) message.retryCount += args.data.retryCount.increment;
        return { count: 1 };
      },
    },
  };
  return { prisma: prisma as unknown as PrismaClient, message, updates };
}

const noEmail = async () => {
  throw new Error("email must not execute");
};

const firstSendReservation = {
  status: "ACTIVE", source: "DIRECT_BOOKING", externalProvider: null, externalId: null,
  paymentState: "PAID", cancelledAt: null, createdAt: new Date(now.getTime() - 86400000),
  checkIn: new Date(now.getTime() + 3600000), checkOut: new Date(now.getTime() + 86400000),
  guestEmail: "guest@example.com", guestPhone: "+17875550101",
  externalRaw: { consent: { smsConsent: true, acceptedAt: "2026-08-01T00:00:00Z" } },
};
const firstSendOptions = { now, firstSendContract: "PRECHECKIN_DELIVERY_V1" as const };

test("certified first SMS permits legacy catch-up but acceptance never closes delivery or repeats", async () => {
  for (const checkIn of [firstSendReservation.checkIn, new Date(now.getTime() - 3600000)]) {
    const f = fakePrisma({ message: { status: "APMS_PENDING" }, reservation: { ...firstSendReservation, checkIn } });
    const intent = claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }, "REQUEST_COMMUNICATION");
    let calls = 0;
    const deps = { sendSms: async () => { calls++; return { sid: "SM-first", status: "queued" as const }; }, sendEmail: noEmail };
    const result = await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma, intent, firstSendOptions, deps);
    assert.equal(result.completion.kind, "WAITING_FOR_EVIDENCE");
    assert.equal(f.message.status, "E7_SENDING");
    assert.equal(f.message.providerMessageId, "SM-first");
    assert.equal(f.message.deliveredAt, null);
    await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma, intent, firstSendOptions, deps);
    assert.equal(calls, 1);
  }
});

test("first email preserves late-booking eligibility and rejects the older booking after arrival", async () => {
  for (const lateBooking of [false, true]) {
    const f = fakePrisma({ message: { status: "APMS_PENDING", channel: "email", to: "guest@example.com",
      body: JSON.stringify({ kind: "PIN_GO_EMAIL_DELIVERY", type: "PRECHECKIN", retryPayload: {} }) },
      reservation: { ...firstSendReservation, checkIn: new Date(now.getTime() - 3600000),
        createdAt: lateBooking ? now : firstSendReservation.createdAt } });
    let calls = 0;
    const result = await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma,
      claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "email" }, "REQUEST_COMMUNICATION"), firstSendOptions,
      { sendSms: async () => { throw Error("unexpected SMS"); }, sendEmail: async () => { calls++; return { data: { id: "EM-first" } }; } });
    assert.equal(result.completion.kind, "WAITING_FOR_EVIDENCE");
    assert.equal(calls, lateBooking ? 1 : 0);
  }
});

test("first-send recheck prevents withdrawn consent, payment loss and inactive reservations reaching a provider", async () => {
  for (const patch of [{ externalRaw: null }, { paymentState: "NONE" }, { status: "CANCELLED" }, { cancelledAt: now }]) {
    const f = fakePrisma({ message: { status: "APMS_PENDING" },
      reservationSequence: [firstSendReservation, { ...firstSendReservation, ...patch }] });
    const result = await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma,
      claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }, "REQUEST_COMMUNICATION"), firstSendOptions,
      { sendSms: async () => { throw Error("must not send"); }, sendEmail: noEmail });
    assert.equal(result.providerCalls, 0);
    assert.equal(result.completion.kind, "WAITING_FOR_EVIDENCE");
    assert.equal(f.message.status, "APMS_PENDING");
  }
});

test("strict first-send rejects OTA, not-due and expired reservations without declaring delivery", async () => {
  for (const patch of [{ source: "Airbnb", externalProvider: "CHANNEX", externalId: "ota" },
    { checkIn: new Date(now.getTime() + 24 * 3600000 + 1), checkOut: new Date(now.getTime() + 48 * 3600000) },
    { checkIn: new Date(now.getTime() - 86400000), checkOut: now }]) {
    const f = fakePrisma({ message: { status: "APMS_PENDING" }, reservation: { ...firstSendReservation, ...patch } });
    const result = await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma,
      claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }, "REQUEST_COMMUNICATION"), firstSendOptions,
      { sendSms: async () => { throw Error("must not send"); }, sendEmail: noEmail });
    assert.equal(result.providerCalls, 0);
    assert.equal(result.completion.kind, "WAITING_FOR_EVIDENCE");
  }
});

test("first-send honors the inclusive 24-hour lead and sends at five hours without repeating or declaring delivery", async () => {
  for (const hours of [24, 5]) {
    for (const channel of ["sms", "email"] as const) {
      const checkIn = new Date(now.getTime() + hours * 3600000);
      const checkOut = new Date(now.getTime() + 48 * 3600000);
      const f = fakePrisma({
        message: { status: "APMS_PENDING", channel,
          ...(channel === "email" ? { to: "guest@example.com",
            body: JSON.stringify({ kind: "PIN_GO_EMAIL_DELIVERY", type: "PRECHECKIN", retryPayload: {} }) } : {}) },
        reservation: { ...firstSendReservation, checkIn, checkOut },
      });
      let calls = 0;
      const deps = {
        sendSms: async () => { assert.equal(channel, "sms"); calls++; return { sid: "SM-24h", status: "queued" as const }; },
        sendEmail: async () => { assert.equal(channel, "email"); calls++; return { data: { id: "EM-24h" } }; },
      };
      const intent = claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel }, "REQUEST_COMMUNICATION");
      const sent = await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma, intent, firstSendOptions, deps);
      assert.equal(sent.providerCalls, 1);
      assert.equal(sent.completion.kind, "WAITING_FOR_EVIDENCE");
      assert.equal(f.message.deliveredAt, null);
      await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma, intent, firstSendOptions, deps);
      assert.equal(calls, 1);
    }
  }
});

test("late provider acknowledgement is retained without delivery success or another send", async () => {
  const f = fakePrisma({});
  let resolve!: (value: any) => void;
  let calls = 0;
  const delivery = new Promise<any>(done => { resolve = done; });
  const intent = claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" });
  const deps = { sendSms: async () => { calls++; return delivery; }, sendEmail: noEmail };
  const result = await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma, intent,
    { now, providerTimeoutMs: 5 }, deps);
  assert.equal(result.completion.kind, "WAITING_FOR_EVIDENCE");
  resolve({ sid: " SM-late " });
  await new Promise(done => setImmediate(done));
  assert.equal(f.message.providerMessageId, "SM-late");
  assert.equal(f.message.status, "E7_SENDING");
  assert.equal(f.message.retryCount, 1);
  assert.equal(f.message.deliveredAt, null);
  await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma, intent, { now }, deps);
  assert.equal(calls, 1);
  assert.deepEqual(f.updates.at(-1).where.retryCount, { in: [0, 1] });
});

test("late response never overwrites an existing provider correlation", async () => {
  const f = fakePrisma({});
  let resolve!: (value: any) => void;
  await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma,
    claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }),
    { now, providerTimeoutMs: 5 }, {
      sendSms: () => new Promise<any>(done => { resolve = done; }), sendEmail: noEmail,
    });
  f.message.providerMessageId = "SM-canonical";
  resolve({ sid: "SM-conflicting" });
  await new Promise(done => setImmediate(done));
  assert.equal(f.message.providerMessageId, "SM-canonical");
  assert.equal(f.message.status, "E7_SENDING");
});

test("blocked Booking.com and Airbnb operational E7 retries never call SMS or email providers", async () => {
  const oldValue = process.env.OTA_GUEST_EXTERNAL_MESSAGING_BLOCKED_PROVIDERS;
  process.env.OTA_GUEST_EXTERNAL_MESSAGING_BLOCKED_PROVIDERS = "AIRBNB,BOOKING_COM";
  try {
    for (const source of ["Airbnb", "BookingCom"]) {
      for (const channel of ["sms", "email"] as const) {
        const f = fakePrisma({
          reservation: {
            source,
            externalProvider: "CHANNEX",
            externalId: "11111111-1111-4111-8111-111111111111",
          },
          message: { channel },
        });
        let calls = 0;
        const result = await executeGuestJourneyCommunicationDeliveryAdapter(
          f.prisma,
          claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel }),
          { now },
          {
            sendSms: async () => { calls++; return { sid: "unexpected" } as any; },
            sendEmail: async () => { calls++; return { id: "unexpected" } as any; },
          },
        );
        assert.equal(calls, 0);
        assert.equal(result.providerCalls, 0);
        assert.equal(f.message.status, "OBSOLETE");
      }
    }
  } finally {
    if (oldValue === undefined) delete process.env.OTA_GUEST_EXTERNAL_MESSAGING_BLOCKED_PROVIDERS;
    else process.env.OTA_GUEST_EXTERNAL_MESSAGING_BLOCKED_PROVIDERS = oldValue;
  }
});

test("missing correlation evidence waits without contacting a provider", async () => {
  const { prisma } = fakePrisma({});
  let calls = 0;
  const result = await executeGuestJourneyCommunicationDeliveryAdapter(
    prisma,
    claim({ communicationType: "PRECHECKIN", channel: "sms" }),
    { now },
    {
      sendSms: async () => { calls += 1; return { sid: "unexpected" } as any; },
      sendEmail: noEmail,
    }
  );
  assert.equal(calls, 0);
  assert.equal(result.providerCalls, 0);
  assert.equal(result.completion.kind, "WAITING_FOR_EVIDENCE");
});

test("a previously SENT correlated message deduplicates without provider replay", async () => {
  const { prisma } = fakePrisma({ message: { status: "SENT", providerMessageId: "SM-old" } });
  let calls = 0;
  const result = await executeGuestJourneyCommunicationDeliveryAdapter(
    prisma,
    claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }),
    { now },
    {
      sendSms: async () => { calls += 1; return { sid: "unexpected" } as any; },
      sendEmail: noEmail,
    }
  );
  assert.equal(calls, 0);
  assert.equal(result.completion.kind, "SUCCEEDED");
});

test("a retry fences the message, preserves recipient/body, and persists provider evidence", async () => {
  const { prisma, message, updates } = fakePrisma({});
  const calls: Array<[string, string]> = [];
  const result = await executeGuestJourneyCommunicationDeliveryAdapter(
    prisma,
    claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }),
    { now, providerTimeoutMs: 100 },
    {
      sendSms: async (to, body) => {
        calls.push([to, body]);
        return { sid: "SM-new" } as any;
      },
      sendEmail: noEmail,
    }
  );
  assert.deepEqual(calls, [["+17875550101", "Existing canonical body"]]);
  assert.equal(updates[0].data.status, "E7_SENDING");
  assert.equal(message.status, "SENT");
  assert.equal(message.providerMessageId, "SM-new");
  assert.equal(message.retryCount, 1);
  assert.equal(result.providerCalls, 1);
  assert.equal(result.completion.kind, "SUCCEEDED");
});

test("missing, empty and non-string SMS acknowledgements remain uncertain without replay", async () => {
  for (const providerResult of [{}, undefined, { sid: "" }, { sid: "   " }, { sid: 123 }, { sid: {} }]) {
    const fixture = fakePrisma({});
    let calls = 0;
    const dependencies = {
      sendSms: async () => { calls++; return providerResult as any; }, sendEmail: noEmail,
    };
    const intent = claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" });
    const first = await executeGuestJourneyCommunicationDeliveryAdapter(fixture.prisma, intent,
      { now, providerTimeoutMs: 50 }, dependencies);
    assert.equal(first.completion.kind, "WAITING_FOR_EVIDENCE");
    assert.equal(fixture.message.status, "E7_SENDING");
    assert.equal(fixture.message.providerMessageId, null);
    assert.equal(fixture.message.retryCount, 1);
    assert.equal(fixture.message.error, "COMMUNICATION_PROVIDER_ACK_MISSING");
    assert.ok(!fixture.updates.some(update => update.data.status === "SENT"));
    const repeated = await executeGuestJourneyCommunicationDeliveryAdapter(fixture.prisma, intent,
      { now, providerTimeoutMs: 50 }, dependencies);
    assert.equal(repeated.providerCalls, 0);
    assert.equal(calls, 1);
  }
});

test("email accepted-shaped responses without a message ID do not close delivery", async () => {
  for (const result of [{ ok: true }, { data: { id: "" } }, { data: { id: null } }]) {
    const fixture = fakePrisma({ message: {
      channel: "email", to: "guest@example.com", communicationType: "DIRECT_BOOKING_GUEST_CONFIRMATION",
      body: JSON.stringify({ kind: "PIN_GO_EMAIL_DELIVERY", type: "DIRECT_BOOKING_GUEST_CONFIRMATION", retryPayload: {} }),
    } });
    const delivered = await executeGuestJourneyCommunicationDeliveryAdapter(fixture.prisma,
      claim({ messageLogId: "message-1", communicationType: "DIRECT_BOOKING_GUEST_CONFIRMATION", channel: "email" }),
      { now, providerTimeoutMs: 50 }, { sendSms: async () => { throw new Error("unexpected SMS"); }, sendEmail: async () => result });
    assert.equal(delivered.completion.kind, "WAITING_FOR_EVIDENCE");
    assert.equal(fixture.message.status, "E7_SENDING");
  }
});

test("all existing valid provider identifier shapes are preserved", async () => {
  for (const result of [{ sid: " SM-valid " }, { data: { id: "SM-valid" } }, { providerMessageId: "SM-valid" }, { id: "SM-valid" }]) {
    const fixture = fakePrisma({});
    const delivered = await executeGuestJourneyCommunicationDeliveryAdapter(fixture.prisma,
      claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }),
      { now, providerTimeoutMs: 50 }, { sendSms: async () => result as any, sendEmail: noEmail });
    assert.equal(delivered.completion.kind, "SUCCEEDED");
    assert.equal(fixture.message.providerMessageId, "SM-valid");
  }
});

test("a definite provider rejection retains the existing FAILED retry path", async () => {
  const fixture = fakePrisma({});
  await assert.rejects(executeGuestJourneyCommunicationDeliveryAdapter(fixture.prisma,
    claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }),
    { now, providerTimeoutMs: 50 }, {
      sendSms: async () => { throw new Error("Provider rejected before acceptance"); }, sendEmail: noEmail,
    }), /Provider rejected before acceptance/);
  assert.equal(fixture.message.status, "FAILED");
});

test("provider timeout leaves an ambiguity fence and blocks automatic duplicate replay", async () => {
  const fixture = fakePrisma({});
  let calls = 0;
  const dependencies = {
    sendSms: async () => {
      calls += 1;
      return new Promise<any>(() => {});
    },
    sendEmail: noEmail,
  };
  const first = await executeGuestJourneyCommunicationDeliveryAdapter(
    fixture.prisma,
    claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }),
    { now, providerTimeoutMs: 5 },
    dependencies
  );
  assert.equal(first.completion.kind, "WAITING_FOR_EVIDENCE");
  assert.equal(fixture.message.status, "E7_SENDING");

  const second = await executeGuestJourneyCommunicationDeliveryAdapter(
    fixture.prisma,
    claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }),
    { now, providerTimeoutMs: 5 },
    dependencies
  );
  assert.equal(second.providerCalls, 0);
  assert.equal(calls, 1);
});

test("cancellation and date changes invalidate obsolete messages without sending", async () => {
  const cancelled = fakePrisma({
    reservation: { status: ReservationStatus.CANCELLED, cancelledAt: now },
  });
  let calls = 0;
  const result = await executeGuestJourneyCommunicationDeliveryAdapter(
    cancelled.prisma,
    claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }),
    { now },
    {
      sendSms: async () => { calls += 1; return { sid: "unexpected" } as any; },
      sendEmail: noEmail,
    }
  );
  assert.equal(calls, 0);
  assert.equal(cancelled.message.status, "OBSOLETE");
  assert.equal(result.completion.kind, "SUCCEEDED");
  if (result.completion.kind === "SUCCEEDED") {
    assert.equal(result.completion.deliveryStatus, "OBSOLETE");
  }
});

test("recipient drift fails closed before the provider boundary", async () => {
  const { prisma } = fakePrisma({ reservation: { guestPhone: "+17875550999" } });
  let calls = 0;
  await assert.rejects(
    executeGuestJourneyCommunicationDeliveryAdapter(
      prisma,
      claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }),
      { now },
      {
        sendSms: async () => { calls += 1; return { sid: "unexpected" } as any; },
        sendEmail: noEmail,
      }
    ),
    /RECIPIENT_CHANGED_OR_INVALID/
  );
  assert.equal(calls, 0);
});

test("legacy final failures escalate through E7 without an automatic provider replay", async () => {
  const { prisma } = fakePrisma({ message: { status: "FAILED_FINAL" } });
  let calls = 0;
  const result = await executeGuestJourneyCommunicationDeliveryAdapter(
    prisma,
    claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }),
    { now },
    {
      sendSms: async () => { calls += 1; return { sid: "unexpected" } as any; },
      sendEmail: noEmail,
    }
  );
  assert.equal(calls, 0);
  assert.equal(result.completion.kind, "RETRYABLE");
  if (result.completion.kind === "RETRYABLE") {
    assert.equal(result.completion.errorCode, "COMMUNICATION_LEGACY_FINAL_FAILURE");
  }
});

test("redacted generic SMS evidence is never sent as guest content", async () => {
  const { prisma } = fakePrisma({ message: { body: "secure link /guest/verify/abcd****" } });
  let calls = 0;
  await assert.rejects(
    executeGuestJourneyCommunicationDeliveryAdapter(
      prisma,
      claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }),
      { now },
      {
        sendSms: async () => { calls += 1; return { sid: "unexpected" } as any; },
        sendEmail: noEmail,
      }
    ),
    /SMS_BODY_NOT_REPLAYABLE/
  );
  assert.equal(calls, 0);
});

test("the tenant, dates and recipient are re-fenced immediately before provider execution", async () => {
  const baseReservation = {
    status: ReservationStatus.ACTIVE,
    guestEmail: "guest@example.com",
    guestPhone: "+17875550101",
    checkIn: new Date("2026-08-24T20:00:00.000Z"),
    checkOut: new Date("2026-08-27T15:00:00.000Z"),
    cancelledAt: null,
  };
  const fixture = fakePrisma({
    reservationSequence: [
      baseReservation,
      { ...baseReservation, guestPhone: "+17875550999" },
    ],
  });
  let calls = 0;
  const result = await executeGuestJourneyCommunicationDeliveryAdapter(
    fixture.prisma,
    claim({ messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms" }),
    { now },
    {
      sendSms: async () => { calls += 1; return { sid: "unexpected" } as any; },
      sendEmail: noEmail,
    }
  );
  assert.equal(calls, 0);
  assert.equal(fixture.message.status, "OBSOLETE");
  assert.equal(result.completion.kind, "SUCCEEDED");
});

test("first-send claims own APMS_PENDING delivery exactly once", async () => {
  const envelope = JSON.stringify({
    kind: "PIN_GO_EMAIL_DELIVERY",
    type: "GUEST_ACCESS_PASSCODE",
    retryPayload: {
      reservationNumber: "PG-2026-000044",
      accessGrantId: "grant-1",
      validFrom: "2026-08-24T20:00:00.000Z",
      validUntil: "2026-08-27T15:00:00.000Z",
      preferredLanguage: "en",
    },
  });
  const { prisma, message } = fakePrisma({
    message: {
      status: "APMS_PENDING",
      communicationType: "GUEST_ACCESS_PASSCODE",
      channel: "email",
      to: "guest@example.com",
      body: envelope,
    },
  });
  let calls = 0;
  const result = await executeGuestJourneyCommunicationDeliveryAdapter(
    prisma,
    claim(
      {
        messageLogId: "message-1",
        communicationType: "GUEST_ACCESS_PASSCODE",
        channel: "email",
      },
      "REQUEST_COMMUNICATION"
    ),
    { now, providerTimeoutMs: 100 },
    {
      sendSms: async () => { throw new Error("sms must not execute"); },
      sendEmail: async (input) => {
        calls += 1;
        assert.equal(input.type, "GUEST_ACCESS_PASSCODE");
        assert.equal(input.to, "guest@example.com");
        assert.equal(input.retryPayload.accessGrantId, "grant-1");
        return { id: "email-new" };
      },
    }
  );
  assert.equal(calls, 1);
  assert.equal(message.status, "SENT");
  assert.equal(result.providerCalls, 1);
  assert.equal(result.completion.kind, "SUCCEEDED");
});

test("queued Channex identity reminder becomes obsolete without contacting a provider", async () => {
  const { prisma, message } = fakePrisma({
    reservation: { externalProvider: "CHANNEX", externalId: "ota-1" },
    message: { communicationType: "GUEST_VERIFICATION_REMINDER" },
  });
  const result = await executeGuestJourneyCommunicationDeliveryAdapter(prisma,
    claim({ messageLogId: "message-1", communicationType: "GUEST_VERIFICATION_REMINDER", channel: "sms" }),
    { now }, { sendSms: async () => { throw new Error("must not send"); }, sendEmail: noEmail });
  assert.equal(result.providerCalls, 0);
  assert.equal(message.status, "OBSOLETE");
});



test("account provenance follows the transport response, including late acknowledgements", async t => {
  const original = process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED;
  t.after(() => {
    if (original === undefined) delete process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED;
    else process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED = original;
  });
  process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED = "1";
  const account = "AC" + "a".repeat(32);
  for (const late of [false, true]) {
    const f = fakePrisma({});
    let resolve!: (result: any) => void;
    let calls = 0;
    const response = {sid: "SM-bound", status: "queued" as const, deliveryAccountKey: account};
    const intent = claim({messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms"});
    const deps = {sendSms: async () => {
      calls++;
      return late ? new Promise<any>(done => {resolve = done;}) : response;
    }, sendEmail: noEmail};
    await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma, intent, {now, providerTimeoutMs: 5}, deps);
    if (late) {
      process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED = "0";
      resolve(response);
      await new Promise(done => setImmediate(done));
    }
    assert.equal(f.message.providerAccountKey, account);
    assert.equal(f.message.providerMessageId, "SM-bound");
    const ack = f.updates.find(update => update.data.providerMessageId === "SM-bound");
    assert.equal(ack.data.providerAccountKey, account, "account and identifier are persisted atomically");
    await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma, intent, {now}, deps);
    assert.equal(calls, 1);
    process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED = "1";
  }
});

test("missing account evidence holds the send fence; disabled binding clears stale provenance", async t => {
  const original = process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED;
  t.after(() => {
    if (original === undefined) delete process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED;
    else process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED = original;
  });
  for (const enabled of ["1", "0"]) {
    process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED = enabled;
    const f = fakePrisma({message: {providerAccountKey: "AC" + "b".repeat(32)}});
    let calls = 0;
    const deps = {sendSms: async () => {calls++; return {sid: "SM-new", status: "queued" as const};}, sendEmail: noEmail};
    const intent = claim({messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms"});
    const result = await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma, intent, {now}, deps);
    assert.equal(f.message.providerAccountKey, null);
    assert.equal(result.completion.kind, enabled === "1" ? "WAITING_FOR_EVIDENCE" : "SUCCEEDED");
    assert.equal(f.message.status, enabled === "1" ? "E7_SENDING" : "SENT");
    await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma, intent, {now}, deps);
    assert.equal(calls, 1);
  }
});

test("first email stores its Resend account beside acceptance without declaring delivery", async t => {
  const original = process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED;
  t.after(() => {
    if (original === undefined) delete process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED;
    else process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED = original;
  });
  process.env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED = "1";
  const f = fakePrisma({message: {status: "APMS_PENDING", channel: "email", to: "guest@example.com",
    body: JSON.stringify({kind: "PIN_GO_EMAIL_DELIVERY", type: "PRECHECKIN", retryPayload: {}})},
    reservation: firstSendReservation});
  const result = await executeGuestJourneyCommunicationDeliveryAdapter(f.prisma,
    claim({messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "email"}, "REQUEST_COMMUNICATION"),
    firstSendOptions, {
      sendSms: async () => {throw Error("unexpected SMS");},
      sendEmail: async () => ({data: {id: "EM-account"}, deliveryAccountKey: "resend_account_1"}),
    });
  assert.equal(result.completion.kind, "WAITING_FOR_EVIDENCE");
  assert.equal(f.message.providerAccountKey, "resend_account_1");
  assert.equal(f.message.providerMessageId, "EM-account");
  assert.equal(f.message.deliveredAt, null);
});

test("real first-send transport refuses an unapproved destination before dispatch", async () => {
  const fixture = fakePrisma({ message: { status: "APMS_PENDING", to: "unapproved@example.invalid" },
    reservation: firstSendReservation });
  const intent = claim({messageLogId: "message-1", communicationType: "PRECHECKIN", channel: "sms"}, "REQUEST_COMMUNICATION");
  const result = await executeGuestJourneyCommunicationDeliveryAdapter(fixture.prisma, intent, firstSendOptions);
  assert.equal(result.providerCalls, 0);
  assert.equal(result.completion.kind, "WAITING_FOR_EVIDENCE");
  assert.equal(result.completion.errorCode, "COMMUNICATION_FIRST_SEND_OUTSIDE_CANARY");
  assert.equal(fixture.updates.length, 0);
});
