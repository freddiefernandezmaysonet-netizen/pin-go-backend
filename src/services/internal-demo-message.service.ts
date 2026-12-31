import { createHash } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

type Input = { prisma: PrismaClient; reservationId: string; propertyId: string; organizationId: string;
  type: string; to: string; channel: "email" | "sms"; body: string; key?: string;
  prepareBody?: () => Promise<string>;
  send: (body: string) => Promise<unknown> };

export function demoMessageState(row: { status?: string | null; providerDeliveryStatus?: string | null }) {
  if (["FAILED", "BOUNCED", "COMPLAINED", "SUPPRESSED", "UNDELIVERED"].includes(row.providerDeliveryStatus ?? "")) return "FAILED";
  if (row.providerDeliveryStatus === "DELIVERED") return "DELIVERED";
  if (row.status === "SENT") return "ACCEPTED";
  if (["DEMO_SENDING", "DEMO_UNKNOWN", "FAILED_FINAL"].includes(row.status ?? "")) return "ATTENTION_REQUIRED";
  return row.status ?? "PENDING";
}

// Reserve durably BEFORE contacting a provider. An ambiguous result must not
// be retried blindly: the original message remains available for reconciliation.
export async function sendInternalDemoMessage(input: Input) {
  const id = `demo-mail-${createHash("sha256").update(JSON.stringify([
    input.reservationId, input.type, input.to, input.key ?? "initial",
  ])).digest("hex")}`;
  const result = (row: { status?: string | null; providerDeliveryStatus?: string | null; providerMessageId?: string | null }, claimed: boolean) => ({
    claimed,
    attempted: true, ok: ["ACCEPTED", "DELIVERED"].includes(demoMessageState(row)),
    status: demoMessageState(row), to: input.to, messageId: id, providerMessageId: row.providerMessageId ?? null,
  });
  // Only the caller that inserts the reservation may contact the provider.
  // Expected replays must not raise unique-constraint errors in PostgreSQL.
  const reserved = await input.prisma.messageLog.createMany({ skipDuplicates: true,
    data: [{ id, reservationId: input.reservationId,
      propertyId: input.propertyId, organizationId: input.organizationId, channel: input.channel,
      to: input.to, body: input.body, provider: input.channel === "email" ? "resend" : "twilio",
      communicationType: input.type, status: "DEMO_SENDING" }] });
  if (reserved.count === 0) {
    return result(await input.prisma.messageLog.findUniqueOrThrow({ where: { id } }), false);
  }
  let body = input.body;
  if (input.prepareBody) {
    try {
      body = await input.prepareBody();
      await input.prisma.messageLog.update({ where: { id }, data: { body } });
    } catch {
      // No provider call was made. Preserve the terminal local preparation error
      // separately from an ambiguous provider result; do not recreate credentials.
      await input.prisma.messageLog.updateMany({ where: { id, status: "DEMO_SENDING" },
        data: { status: "FAILED_FINAL", error: "DEMO_LOCAL_PREPARATION_FAILED" } });
      return result(await input.prisma.messageLog.findUniqueOrThrow({ where: { id } }), true);
    }
  }
  try {
    const sent: any = await input.send(body);
    const providerMessageId = typeof sent === "string" ? sent : sent?.data?.id ?? sent?.id ?? sent?.sid ?? sent?.providerMessageId;
    if (!providerMessageId || sent?.error) throw new Error("DEMO_PROVIDER_ACCEPTANCE_UNCONFIRMED");
    const row = await input.prisma.messageLog.update({ where: { id }, data: {
      status: "SENT", providerMessageId, error: null,
    } });
    await input.prisma.messageDispatchLog.create({ data: { reservationId: input.reservationId,
      type: input.type, channel: input.channel, status: "SENT" } });
    return result(row, true);
  } catch {
    await input.prisma.messageLog.updateMany({ where: { id, status: "DEMO_SENDING" },
      data: { status: "DEMO_UNKNOWN", error: "Provider result requires reconciliation; automatic resend prevented." } });
    return result(await input.prisma.messageLog.findUniqueOrThrow({ where: { id } }), true);
  }
}
