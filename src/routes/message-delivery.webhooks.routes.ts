import { extractDirectPrecheckinTag, isScopedDirectPrecheckinReceiptAllowed } from "../services/guest-journey-direct-precheckin-scope";
import { captureVerifiedDeliveryReceipt } from "../services/message-delivery-receipt-capture.service";
import { Router } from "express";
import type { PrismaClient } from "@prisma/client";
import Twilio from "twilio";
import { extractResendCanaryTag, isCanaryMessageId, isScopedCanaryReceiptAllowed } from "../services/guest-journey-canary-receipt-scope";
import { RESEND_QA_RECIPIENT } from "../services/guest-journey-canary-resend-test-mode";

import {
  normalizeResendDeliveryEvent,
  normalizeTwilioDeliveryCallback,
  recordMessageDeliveryOutcome,
  verifyResendWebhookSignature,
} from "../services/guest-journey-communications-delivery-outcome.service";

function clean(value: unknown): string {
  return String(value ?? "").trim();
}

function deliveryWebhooksEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.MESSAGE_DELIVERY_WEBHOOKS_ENABLED === "1";
}

function publicApiBaseUrl(env: NodeJS.ProcessEnv): string | null {
  const raw =
    clean(env.PUBLIC_API_BASE_URL) ||
    clean(env.API_BASE_URL) ||
    clean(env.PUBLIC_BASE_URL);

  if (!raw) return null;

  try {
    const url = new URL(raw);
    if (
      env.NODE_ENV === "production" &&
      url.protocol !== "https:"
    ) {
      return null;
    }

    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function twilioCallbackUrl(env: NodeJS.ProcessEnv): string | null {
  const base = publicApiBaseUrl(env);
  return base
    ? `${base}/webhooks/delivery/twilio`
    : null;
}

export function buildMessageDeliveryWebhookRouter(
  prisma: PrismaClient,
  env: NodeJS.ProcessEnv = process.env
) {
  const router = Router();

  router.post(
    ["/webhooks/delivery/resend", "/webhooks/delivery/resend/canary"],
    async (req: any, res) => {
      const canary = req.path.replace(/\/+$/, "") === "/webhooks/delivery/resend/canary";
      if (canary ? env.GUEST_JOURNEY_CANARY_EXECUTE !== "1" ||
          env.GUEST_JOURNEY_CANARY_EMAIL_CALLBACK_ENABLED !== "1" : !deliveryWebhooksEnabled(env)) {
        return res.status(404).json({
          ok: false,
          error: "MESSAGE_DELIVERY_WEBHOOKS_DISABLED",
        });
      }

      const webhookSecret =
        clean(canary ? env.GUEST_JOURNEY_CANARY_RESEND_WEBHOOK_SECRET : env.RESEND_WEBHOOK_SECRET);

      if (!webhookSecret) {
        return res.status(503).json({
          ok: false,
          error: "RESEND_WEBHOOK_SECRET_MISSING",
        });
      }

      const rawBody = Buffer.isBuffer(req.rawBody)
        ? req.rawBody.toString("utf8")
        : null;

      if (!rawBody) {
        return res.status(400).json({
          ok: false,
          error: "RESEND_WEBHOOK_RAW_BODY_MISSING",
        });
      }

      const svixId =
        clean(req.header("svix-id"));
      const svixTimestamp =
        clean(req.header("svix-timestamp"));
      const svixSignature =
        clean(req.header("svix-signature"));

      if (
        !svixId ||
        !svixTimestamp ||
        !svixSignature
      ) {
        return res.status(400).json({
          ok: false,
          error: "RESEND_WEBHOOK_SIGNATURE_HEADERS_MISSING",
        });
      }

      const signatureValid =
        verifyResendWebhookSignature({
          payload: rawBody,
          secret: webhookSecret,
          id: svixId,
          timestamp: svixTimestamp,
          signature: svixSignature,
        });

      if (!signatureValid) {
        return res.status(403).json({
          ok: false,
          error: "RESEND_WEBHOOK_SIGNATURE_INVALID",
        });
      }

      let event: unknown;

      try {
        event = JSON.parse(rawBody);
      } catch {
        return res.status(400).json({
          ok: false,
          error: "RESEND_WEBHOOK_PAYLOAD_INVALID",
        });
      }

      const outcome =
        normalizeResendDeliveryEvent(event);

      if (!outcome) {
        return res.status(202).json({
          ok: true,
          ignored: true,
        });
      }

      try {
        // Resend's existing team-wide webhook cannot filter by sending key.
        // Reuse its original signature verification, but capture only the
        // explicitly enabled, synthetic, exact-scope canary. Untagged Legacy
        // events keep their existing path and capture configuration.
        const directTag = extractDirectPrecheckinTag(event);
        const direct = !canary && directTag.tagged;
        if (direct && (!directTag.messageId || !directTag.recipient ||
          !await isScopedDirectPrecheckinReceiptAllowed(prisma,env,"email",directTag.messageId,directTag.recipient,outcome))) {
          // Never let a tagged direct event fall through into Legacy.
          return res.status(202).json({ok:true,ignored:true});
        }
        const tag = extractResendCanaryTag(event);
        const sharedCanary = !canary &&
          env.GUEST_JOURNEY_CANARY_EMAIL_SHARED_WEBHOOK_ENABLED === "1" &&
          tag.tagged;
        if (canary || sharedCanary) {
          if (sharedCanary && (
              env.GUEST_JOURNEY_CANARY_RESEND_TEST_MODE !== "1" ||
              env.MESSAGE_DELIVERY_ACCOUNT_BINDING_ENABLED !== "1" ||
              !env.GUEST_JOURNEY_CANARY_RESEND_TEST_ACCOUNT_KEY?.trim() ||
              env.GUEST_JOURNEY_CANARY_RESEND_TEST_ACCOUNT_KEY.trim() !== env.MESSAGE_DELIVERY_RESEND_ACCOUNT_KEY?.trim() ||
              tag.recipient !== RESEND_QA_RECIPIENT)) {
            return res.status(202).json({ok:true,ignored:true});
          }
          if (!tag.messageId || !tag.recipient ||
              !await isScopedCanaryReceiptAllowed(prisma,env,"email",tag.messageId,tag.recipient,outcome)) {
            return res.status(202).json({ok:true,ignored:true});
          }
        }
        const receipt = await captureVerifiedDeliveryReceipt(prisma, outcome, { eventId: svixId },
          canary || sharedCanary || direct ? {...env, MESSAGE_DELIVERY_RECEIPT_INBOX_MODE:"CAPTURE"} : env);
        if ((sharedCanary || direct) && !receipt.retained) throw Error("RESEND_SHARED_CANARY_RECEIPT_NOT_RETAINED");
        if (receipt.retained) {
          return res.status(200).json({ ok: true, retained: true, matched: false, applied: false });
        }
        const result =
          await recordMessageDeliveryOutcome(
            prisma,
            outcome
          );

        return res.status(200).json({
          ok: true,
          matched: result.matched,
          applied: result.applied,
        });
      } catch (error) {
        console.error(
          "[MESSAGE_DELIVERY_RESEND_WEBHOOK_FAILED]",
          {
            providerMessageId:
              outcome.providerMessageId,
            status: outcome.status,
            error:
              error instanceof Error
                ? error.message
                : String(error),
          }
        );

        return res.status(500).json({
          ok: false,
          error: "MESSAGE_DELIVERY_OUTCOME_PERSIST_FAILED",
        });
      }
    }
  );

  router.post(
    ["/webhooks/delivery/twilio", "/webhooks/delivery/twilio/canary/:messageId", "/webhooks/delivery/twilio/direct/:messageId"],
    async (req: any, res) => {
      const messageId: string|undefined=req.params.messageId;
      const direct=typeof req.path==="string" && req.path.startsWith("/webhooks/delivery/twilio/direct/");
      if (messageId && !isCanaryMessageId(messageId)) return res.sendStatus(404);
      if (direct ? !deliveryWebhooksEnabled(env) : messageId ? env.GUEST_JOURNEY_CANARY_EXECUTE !== "1" ||
          env.GUEST_JOURNEY_CANARY_SMS_CALLBACK_ENABLED !== "1" : !deliveryWebhooksEnabled(env)) {
        return res.status(404).send(
          "MESSAGE_DELIVERY_WEBHOOKS_DISABLED"
        );
      }

      const authToken =
        clean(env.TWILIO_AUTH_TOKEN);
      const baseCallbackUrl = twilioCallbackUrl(env);
      const callbackUrl = baseCallbackUrl && (messageId ? baseCallbackUrl + (direct ? "/direct/" : "/canary/") + messageId : baseCallbackUrl);
      const signature =
        clean(req.header("x-twilio-signature"));

      if (!authToken || !callbackUrl) {
        return res.status(503).send(
          "TWILIO_DELIVERY_WEBHOOK_CONFIG_MISSING"
        );
      }

      if (!signature) {
        return res.status(403).send(
          "TWILIO_SIGNATURE_MISSING"
        );
      }

      const valid = Twilio.validateRequest(
        authToken,
        signature,
        callbackUrl,
        req.body ?? {}
      );

      if (!valid) {
        return res.status(403).send(
          "TWILIO_SIGNATURE_INVALID"
        );
      }

      const outcome =
        normalizeTwilioDeliveryCallback(
          req.body ?? {}
        );

      if (!outcome) {
        return res.status(204).send();
      }

      try {
        if (messageId) {
          if (req.body?.AccountSid !== env.TWILIO_ACCOUNT_SID) return res.sendStatus(403);
          if (!await (direct ? isScopedDirectPrecheckinReceiptAllowed : isScopedCanaryReceiptAllowed)(prisma,env,"sms",messageId,clean(req.body?.To),outcome)) return res.sendStatus(404);
        }
        const receipt = await captureVerifiedDeliveryReceipt(prisma, outcome, { accountSid: clean(req.body?.AccountSid) },
          messageId ? {...env, MESSAGE_DELIVERY_RECEIPT_INBOX_MODE:"CAPTURE"} : env);
        if (receipt.retained) return res.status(204).send();
        await recordMessageDeliveryOutcome(
          prisma,
          outcome
        );

        return res.status(204).send();
      } catch (error) {
        console.error(
          "[MESSAGE_DELIVERY_TWILIO_WEBHOOK_FAILED]",
          {
            providerMessageId:
              outcome.providerMessageId,
            status: outcome.status,
            error:
              error instanceof Error
                ? error.message
                : String(error),
          }
        );

        return res.status(500).send(
          "MESSAGE_DELIVERY_OUTCOME_PERSIST_FAILED"
        );
      }
    }
  );

  return router;
}

export const __messageDeliveryWebhookInternals = {
  deliveryWebhooksEnabled,
  publicApiBaseUrl,
  twilioCallbackUrl,
};
