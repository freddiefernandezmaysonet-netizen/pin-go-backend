/**
 * Manual reservations paid through a Stripe Checkout link.
 * A policy only: input evidence must come from authenticated server reads.
 * Applying FINALIZE_ATOMICALLY and RELEASE_ATOMICALLY requires the same
 * serializable transaction that owns the hold and writes the durable result.
 * No external API, database write, or messages in this module.
 */
export type LegacyPaymentMode = "NONE" | "PAID";
export type ManualPaymentMode = LegacyPaymentMode | "STRIPE_LINK";
export type IntentState = "HOLD_STAGED" | "AWAITING_PAYMENT" | "PROCESSING" |
  "CONFIRMED" | "CLOSED_UNPAID" | "REVIEW";
export type PaymentIntentRecord = Readonly<{
  organizationId: string;
  propertyId: string;
  requestId: string;
  accountId: string;
  sessionId: string | null;
  acceptedPaymentIntentId: string | null;
  amountCents: number;
  currency: string;
  state: IntentState;
  holdId: string;
}>;
export type HoldEvidence = Readonly<{
  id: string; organizationId: string; propertyId: string; requestId: string;
  state: "ACTIVE" | "RELEASED" | "CONSUMED";
  conflictingBooking: boolean;
  distributionRequired: boolean; distributionConfirmed: boolean;
}>;
export type PaymentSnapshot = Readonly<{
  // A verified GET in the connected account, never values supplied by a guest.
  accountId: string; sessionId: string; flow: string;
  requestId: string; organizationId: string; propertyId: string;
  status: "open" | "complete" | "expired";
  paymentStatus: "paid" | "unpaid" | "no_payment_required";
  amountTotal: number; currency: string;
  paymentIntentId: string | null;
  paymentIntentStatus: "succeeded" | "processing" | "requires_payment_method" |
    "requires_action" | "requires_confirmation" | "requires_capture" | "canceled" | null;
  amountReceived: number | null;
  // A signed checkout.session.async_payment_failed event plus current matching
  // authoritative session/intent read. A failure event alone is not enough.
  verifiedTerminalAsyncFailure: boolean;
}>;
export type Decision =
  | { action: "LEGACY"; mode: LegacyPaymentMode }
  | { action: "STAGE_HOLD" }
  | { action: "CREATE_LINK" }
  | { action: "REUSE_LINK" }
  | { action: "WAIT"; state: "HOLD_STAGED" | "AWAITING_PAYMENT" | "PROCESSING" }
  | { action: "FINALIZE_ATOMICALLY"; paymentIntentId: string; amountCents: number }
  | { action: "RELEASE_ATOMICALLY" }
  | { action: "NOOP" }
  | { action: "REVIEW"; reason: string }
  | { action: "REJECT"; reason: string };

export function stageManualPayment(input: {
  mode: unknown; organizationId: string; propertyOwnerId: string;
  canManage: boolean; amountCents: number; currency: string;
  connectedAccountId: string | null; chargesEnabled: boolean;
  checkInMs: number; checkOutMs: number; nowMs: number;
}): Decision {
  if (!input.canManage || !input.organizationId || input.organizationId !== input.propertyOwnerId)
    return {action:"REJECT",reason:"PROPERTY_NOT_AUTHORIZED"};
  if (input.mode === "NONE" || input.mode === "PAID") return {action:"LEGACY",mode:input.mode};
  if (input.mode !== "STRIPE_LINK") return {action:"REJECT",reason:"INVALID_PAYMENT_MODE"};
  if (!input.connectedAccountId || !input.chargesEnabled)
    return {action:"REJECT",reason:"STRIPE_CONNECT_NOT_READY"};
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0 || input.currency !== "usd")
    return {action:"REJECT",reason:"INVALID_PAYMENT_TOTAL"};
  if (![input.checkInMs,input.checkOutMs,input.nowMs].every(Number.isFinite) ||
      input.checkInMs < input.nowMs || input.checkOutMs <= input.checkInMs)
    return {action:"REJECT",reason:"INVALID_DATES"};
  return {action:"STAGE_HOLD"};
}

function ownsHold(request: PaymentIntentRecord, hold: HoldEvidence): boolean {
  return hold.id === request.holdId && hold.requestId === request.requestId &&
    hold.organizationId === request.organizationId && hold.propertyId === request.propertyId;
}

export function preparePaymentLink(request: PaymentIntentRecord, hold: HoldEvidence): Decision {
  if (!ownsHold(request,hold) || hold.state !== "ACTIVE" || hold.conflictingBooking)
    return {action:"REVIEW",reason:"HOLD_NOT_AVAILABLE"};
  if (hold.distributionRequired && !hold.distributionConfirmed)
    return {action:"WAIT",state:"HOLD_STAGED"};
  if (request.state === "AWAITING_PAYMENT" && request.sessionId) return {action:"REUSE_LINK"};
  if (request.state !== "HOLD_STAGED" || request.sessionId)
    return {action:"REJECT",reason:"LINK_NOT_ELIGIBLE"};
  return {action:"CREATE_LINK"};
}

export function reconcileManualPayment(
  request: PaymentIntentRecord, hold: HoldEvidence, snapshot: PaymentSnapshot,
): Decision {
  // A mismatch stays fenced; a provider acknowledgement or client URL cannot
  // substitute for the exact verified account, session, and amount.
  if (!request.sessionId || request.sessionId !== snapshot.sessionId ||
      snapshot.flow !== "manual_reservation_payment" ||
      snapshot.accountId !== request.accountId || snapshot.requestId !== request.requestId ||
      snapshot.organizationId !== request.organizationId || snapshot.propertyId !== request.propertyId ||
      snapshot.currency !== request.currency || snapshot.amountTotal !== request.amountCents ||
      !Number.isSafeInteger(request.amountCents) || request.amountCents <= 0)
    return {action:"REVIEW",reason:"PAYMENT_SCOPE_MISMATCH"};

  const paid = snapshot.status === "complete" && snapshot.paymentStatus === "paid" &&
    !!snapshot.paymentIntentId && snapshot.paymentIntentStatus === "succeeded" &&
    snapshot.amountReceived === request.amountCents;

  if (request.state === "CONFIRMED") {
    return paid && snapshot.paymentIntentId === request.acceptedPaymentIntentId
      ? {action:"NOOP"} : {action:"REVIEW",reason:"CONFIRMED_PAYMENT_MISMATCH"};
  }
  const noCollectedFunds = snapshot.amountReceived === 0 ||
    (snapshot.paymentIntentId === null && snapshot.amountReceived === null);
  const verifiedAbsentIntent = snapshot.paymentIntentId === null &&
    snapshot.paymentIntentStatus === null;
  const verifiedInactiveIntent = !!snapshot.paymentIntentId &&
    (snapshot.paymentIntentStatus === "canceled" ||
     snapshot.paymentIntentStatus === "requires_payment_method");
  const definitelyExpiredAndUnpaid = snapshot.status === "expired" &&
    snapshot.paymentStatus === "unpaid" && noCollectedFunds &&
    (verifiedAbsentIntent || verifiedInactiveIntent);
  const definitelyFailed = snapshot.status === "complete" && snapshot.paymentStatus === "unpaid" &&
    snapshot.verifiedTerminalAsyncFailure && noCollectedFunds && verifiedInactiveIntent;

  if (request.state === "CLOSED_UNPAID") {
    return definitelyExpiredAndUnpaid || definitelyFailed
      ? {action:"NOOP"} : {action:"REVIEW",reason:"PAYMENT_AFTER_HOLD_RELEASE"};
  }
  if (request.state === "REVIEW" || request.state === "HOLD_STAGED")
    return {action:"REVIEW",reason:"PAYMENT_STATE_REQUIRES_RECONCILIATION"};
  if (!ownsHold(request,hold) || hold.state !== "ACTIVE")
    return {action:"REVIEW",reason:"HOLD_NOT_AVAILABLE"};

  if (paid) {
    if (hold.conflictingBooking || (hold.distributionRequired && !hold.distributionConfirmed))
      return {action:"REVIEW",reason:"PAID_BUT_INVENTORY_NOT_VERIFIED"};
    return {action:"FINALIZE_ATOMICALLY",paymentIntentId:snapshot.paymentIntentId!,
      amountCents:request.amountCents};
  }
  if (snapshot.paymentStatus === "paid" || snapshot.paymentIntentStatus === "succeeded" ||
      (snapshot.amountReceived ?? 0) > 0 || snapshot.paymentStatus === "no_payment_required")
    return {action:"REVIEW",reason:"PAYMENT_EVIDENCE_INCONSISTENT"};
  if (snapshot.paymentIntentStatus === "processing" ||
      snapshot.paymentIntentStatus === "requires_capture" ||
      snapshot.paymentIntentStatus === "requires_action" ||
      snapshot.paymentIntentStatus === "requires_confirmation")
    return {action:"WAIT",state:"PROCESSING"};

  if (definitelyExpiredAndUnpaid || definitelyFailed) return {action:"RELEASE_ATOMICALLY"};
  return {action:"WAIT",state:snapshot.status === "complete" || request.state === "PROCESSING"
    ? "PROCESSING" : "AWAITING_PAYMENT"};
}
