import {settledBasisForReservation,matchesSettledProviderBalance} from "./manual-reservation-adjusted-balance";
import {readVerifiedManualPaymentBalance,type BalanceStripe} from "./manual-reservation-payment-balance";
import {reductionRefundSummary,readManualNoRefundOperation,reconcileManualNoRefundOperation} from "./manual-reservation-reduction-refund";
import {createHash} from "node:crypto";
import {manualPaymentIssuanceEnabledForProperty} from "./manual-reservation-payment.runtime";
import {applyManualReservationDiscount,readManualDiscountSnapshot,manualDiscountBreakdownFields,InvalidManualDiscount} from "./manual-reservation-discount.policy";
import type {CancellationPolicySnapshot} from "./cancellation-policy.service";
import {isManualStripeLinkReservation,verifiedManualStripeLinkReservation} from "./manual-reservation-payment-origin";
import { PrismaClient, ReservationStatus } from "@prisma/client";
import { fromZonedTime, formatInTimeZone } from "date-fns-tz";
import { calculateDirectBookingPricing } from "./direct-booking-pricing.service";
import { reconcileReservation } from "./reservation.reconcile.service";
import { persistChannexAriReservationIntent } from "../pms/outbound/channex-ari-reservation-producer.service";
import { checkPropertyAvailability } from "./availability.service";
import {startPaymentRequest,type DB,type Ports,type StoredRequest} from "./manual-reservation-payment.store";
import {evaluateGuestReservationModificationReduction} from "./guest-reservation-modification.service";
import {manualPaymentTerms} from "./manual-reservation-payment-terms";
import { runIngestTransaction } from "./direct-booking-ingest-transaction";

const prisma = new PrismaClient();

export type ManualReservationDateChangeDependencies = {
  prisma: any;
  calculatePricing: typeof calculateDirectBookingPricing;
  reconcile: typeof reconcileReservation;
  persistChannexIntent: typeof persistChannexAriReservationIntent;
  now: () => Date;
  checkAvailability: typeof checkPropertyAvailability;
};

const defaultDependencies: ManualReservationDateChangeDependencies = {
  prisma,
  calculatePricing: calculateDirectBookingPricing,
  reconcile: reconcileReservation,
  persistChannexIntent: persistChannexAriReservationIntent,
  now: () => new Date(),
  checkAvailability: checkPropertyAvailability,
};

function isDateOnly(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

function buildPropertyDate(value: string, time: string, timezone: string) {
  const [hours, minutes] = String(time || "00:00").split(":").map(Number);
  const localDateTime = `${value.trim()}T${String(hours ?? 0).padStart(2, "0")}:${String(minutes ?? 0).padStart(2, "0")}:00`;
  return fromZonedTime(localDateTime, timezone);
}

function roundMoney(value: number) {
  return Math.round(value * 100) / 100;
}

export class ManualReservationDateChangeError extends Error {
  statusCode: number;
  code: string;
  details?: unknown;

  constructor(code: string, message: string, statusCode = 400, details?: unknown) {
    super(message);
    this.name = "ManualReservationDateChangeError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

function reservationChangedReviewRequired() {
  return new ManualReservationDateChangeError(
    "RESERVATION_CHANGED_REVIEW_REQUIRED",
    "The reservation changed after the preview. Review the change again before confirming.",
    409,
  );
}

/** Equal-price changes preserve the exact original charge. All other financial
 * paths stay fenced until their separate payment/refund contract is ready. */
async function assertPaidManualDateChangeState(db:any,r:any,organizationId:string,now:Date,allowSettledReduction=false) {
  if(!await verifiedManualStripeLinkReservation(db,r,organizationId)||
    r.status!=="ACTIVE"||r.paymentState!=="PAID"||r.checkIn<=now||r.cancellationRequestedAt||
    !Number.isFinite(Number(r.totalAmount))||Number(r.totalAmount)<=0||
    (Math.round(Number(r.totalAmount)*100)!==Math.round(Number(r.amountCollected)*100)&&
     (!allowSettledReduction||!await settledBasisForReservation(db,r,organizationId))))
    throw new ManualReservationDateChangeError("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED",
      "The paid reservation is not eligible for a date change.",409);
  const [original]=await db.$queryRawUnsafe('SELECT "amountCents","currency","quote" FROM "ManualReservationPaymentRequest" WHERE "id"=$1',r.externalId);
  if(!original||original.currency!==String(r.currency).toLowerCase())
    throw new ManualReservationDateChangeError("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED","The original payment needs review.",409);
  // A later change can follow an earlier paid increase. Keep the original
  // receipt bound and sum only exact confirmed incremental receipts; never
  // mistake the most recent Checkout for the entire collected amount.
  const additional=await db.$queryRawUnsafe(`SELECT r."amountCents",r."accountId",r."currency",r."acceptedPaymentIntentId",a."state" AS "activationState"
    FROM "ManualReservationPaymentRequest" r LEFT JOIN "ManualReservationDateChangeActivation" a ON a."requestId"=r."id"
    WHERE r."targetReservationId"=$1 AND r."organizationId"=$2 AND r."propertyId"=$3 AND r."state"='CONFIRMED'`,r.id,organizationId,r.propertyId);
  if(additional.some((x:any)=>x.accountId!==r.stripeConnectedAccountId||x.currency!==original.currency||!x.acceptedPaymentIntentId||
      x.activationState!=="DONE"||!Number.isSafeInteger(x.amountCents)||x.amountCents<=0)||
    original.amountCents+additional.reduce((n:number,x:any)=>n+x.amountCents,0)!==Math.round(Number(r.amountCollected)*100))
    throw new ManualReservationDateChangeError("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED","A previous payment or operational date change needs review.",409);
  if((await db.$queryRawUnsafe('SELECT "id" FROM "ManualReservationPaymentRequest" WHERE "targetReservationId"=$1 AND "state" NOT IN (\'CONFIRMED\',\'CLOSED_UNPAID\') LIMIT 1',r.id)).length)
    throw new ManualReservationDateChangeError("ACTIVE_RESERVATION_MODIFICATION_EXISTS","Another reservation modification is already in progress.",409);
  if(await db.reservationModification.findFirst({where:{reservationId:r.id,status:{notIn:["APPLIED","CANCELLED","EXPIRED","PAYMENT_FAILED"]}},select:{id:true}}))
    throw new ManualReservationDateChangeError("ACTIVE_RESERVATION_MODIFICATION_EXISTS","Another reservation modification is already in progress.",409);
  const policy=original.quote?.cancellationPolicySnapshot;
  if(!policy||!Array.isArray(policy.nonRefundableScenarios)||!Array.isArray(policy.refundRules))throw new ManualReservationDateChangeError("FROZEN_CANCELLATION_POLICY_REQUIRED","The frozen payment policy needs review.",409);
  return policy;
}

async function prepareManualReservationDateChange(input: {
  organizationId: string;
  requestedByRole?: string;
  expectedPropertyId?: string;
  verifiedGuestToken?:string;
  reservationId: string;
  checkInDate: string;
  checkOutDate: string;
}, dependencies: ManualReservationDateChangeDependencies = defaultDependencies) {
  if (!isDateOnly(input.checkInDate) || !isDateOnly(input.checkOutDate)) {
    throw new ManualReservationDateChangeError("INVALID_RESERVATION_DATES", "Check-in and check-out must use YYYY-MM-DD.", 400);
  }

  const reservation = await dependencies.prisma.reservation.findFirst({
    where: { id: input.reservationId, ...(input.expectedPropertyId ? {propertyId:input.expectedPropertyId} : {}), ...(input.verifiedGuestToken?{guestToken:input.verifiedGuestToken,guestTokenExpiresAt:{gt:dependencies.now()}}:{}), property: { organizationId: input.organizationId } },
    select: {
      id: true,
      reservationNumber: true,
      guestName: true,
      guestEmail: true,
      guestPhone: true,
      preferredLanguage: true,
      source: true,
      externalProvider: true,
      externalRaw: true,
      externalId: true,
      stripeCheckoutSessionId: true,
      stripePaymentIntentId: true,
      stripeConnectedAccountId: true,
      paymentState: true,
      amountCollected: true,
      cancellationRequestedAt: true,
      guestTokenExpiresAt: true,
      lastReconciledCheckIn: true,
      lastReconciledCheckOut: true,
      status: true,
      checkIn: true,
      checkOut: true,
      updatedAt: true,
      totalAmount: true,
      currency: true,
      propertyId: true,
      selectedAmenityIds: true,
      pricingBreakdown: true,
      property: {
        select: {
          organizationId: true,
          timezone: true,
          checkInTime: true,
          checkOutTime: true,
          distributionEnabled: true,
          distributionStatus: true,
        },
      },
    },
  });

  if (!reservation) throw new ManualReservationDateChangeError("MANUAL_RESERVATION_NOT_FOUND", "Manual reservation not found.", 404);
  if (reservation.status !== ReservationStatus.ACTIVE) throw new ManualReservationDateChangeError("MANUAL_RESERVATION_NOT_ACTIVE", "Only active manual reservations can be changed.", 409);
  if (String(reservation.source ?? "").toUpperCase() !== "MANUAL") throw new ManualReservationDateChangeError("MANUAL_RESERVATION_REQUIRED", "Only manual reservations can be changed with this action.", 409);

  const paidViaStripe = isManualStripeLinkReservation(reservation);
  let frozenPolicy: CancellationPolicySnapshot|undefined;
  if (paidViaStripe) {
    if(!input.verifiedGuestToken&&!["ORG_ADMIN","ADMIN","PLATFORM_ADMIN"].includes(input.requestedByRole??""))throw new ManualReservationDateChangeError("ORG_ADMIN_REQUIRED","Only an organization administrator can change a Stripe-paid manual reservation.",403);
    frozenPolicy=await assertPaidManualDateChangeState(dependencies.prisma,reservation,input.organizationId,dependencies.now(),!input.verifiedGuestToken);
  }
  const timezone = String(reservation.property.timezone ?? "").trim();
  if (!timezone) throw new ManualReservationDateChangeError("PROPERTY_TIMEZONE_REQUIRED", "Property timezone is required before changing reservation dates.", 409);

  const proposedCheckIn = buildPropertyDate(input.checkInDate, reservation.property.checkInTime ?? "16:00", timezone);
  const proposedCheckOut = buildPropertyDate(input.checkOutDate, reservation.property.checkOutTime ?? "11:00", timezone);

  if (Number.isNaN(proposedCheckIn.getTime()) || Number.isNaN(proposedCheckOut.getTime()) || proposedCheckOut <= proposedCheckIn) {
    throw new ManualReservationDateChangeError("INVALID_RESERVATION_DATES", "Check-in and check-out dates are invalid.", 400);
  }
  if (paidViaStripe && (formatInTimeZone(proposedCheckIn,timezone,"yyyy-MM-dd")!==input.checkInDate ||
      formatInTimeZone(proposedCheckOut,timezone,"yyyy-MM-dd")!==input.checkOutDate))
    throw new ManualReservationDateChangeError("INVALID_RESERVATION_DATES","Check-in and check-out dates are invalid.",400);
  if (proposedCheckIn <= dependencies.now()) throw new ManualReservationDateChangeError("RESERVATION_DATE_CHANGE_REQUIRES_FUTURE_STAY", "Reservation dates must remain in the future.", 409);

  const availability = await dependencies.checkAvailability({ propertyId: reservation.propertyId,
    checkIn: proposedCheckIn, checkOut: proposedCheckOut, excludeReservationId: reservation.id }, dependencies.prisma);
  if (!availability.available) throw new ManualReservationDateChangeError("RESERVATION_DATE_CHANGE_CONFLICT",
    "The proposed dates conflict with occupancy, a pending change, cleaning or a blocked date.", 409, availability.conflict);

  const originalPricing = await dependencies.calculatePricing({
    propertyId: reservation.propertyId,
    checkIn: proposedCheckIn,
    checkOut: proposedCheckOut,
    selectedAmenityIds: reservation.selectedAmenityIds ?? [],
    excludeReservationId: reservation.id,
    ...(paidViaStripe ? {stayDateKeys:{checkIn:input.checkInDate,checkOut:input.checkOutDate}} : {}),
  });

  const pricing=(()=>{
    try{return applyManualReservationDiscount(originalPricing,readManualDiscountSnapshot(reservation.pricingBreakdown),true);}
    catch(e){if(e instanceof InvalidManualDiscount)throw new ManualReservationDateChangeError(e.code,"The original manual discount needs review before changing dates.",409);throw e;}
  })();
  const proposedTotal = Number((pricing as any).totalAmount ?? 0);
  const currency = String((pricing as any).currency ?? reservation.currency ?? "usd").trim().toLowerCase();
  const currentTotal = reservation.totalAmount == null ? null : Number(reservation.totalAmount);
  if (!Number.isFinite(proposedTotal) || proposedTotal < 0) throw new ManualReservationDateChangeError("MANUAL_RESERVATION_PRICING_INVALID", "Pin&Go could not calculate a valid total for the proposed dates.", 409);

  return {
    reservation,
    timezone,
    proposedCheckIn,
    proposedCheckOut,
    pricing,
    proposedTotal: roundMoney(proposedTotal),
    currentTotal: currentTotal == null ? null : roundMoney(currentTotal),
    currency,
    paidViaStripe,
    frozenPolicy,
  };
}

function classifyManualReduction(prepared:Awaited<ReturnType<typeof prepareManualReservationDateChange>>) {
  const difference=prepared.currentTotal==null?null:Math.round((prepared.proposedTotal-prepared.currentTotal)*100);
  if(!prepared.paidViaStripe||String(prepared.reservation.currency).toLowerCase()!==prepared.currency||difference===null||difference>=0||!prepared.frozenPolicy)return null;
  const policy=evaluateGuestReservationModificationReduction({amountDifferenceCents:difference,
    currentCheckIn:prepared.reservation.checkIn,currentCheckOut:prepared.reservation.checkOut,
    proposedCheckIn:prepared.proposedCheckIn,proposedCheckOut:prepared.proposedCheckOut,
    nonRefundableScenarios:prepared.frozenPolicy.nonRefundableScenarios});
  const ordinal=(d:Date)=>Date.parse(formatInTimeZone(d,prepared.timezone,"yyyy-MM-dd")+"T00:00:00Z")/86400000;
  const currentNights=ordinal(prepared.reservation.checkOut)-ordinal(prepared.reservation.checkIn);
  const proposedNights=ordinal(prepared.proposedCheckOut)-ordinal(prepared.proposedCheckIn);
  // Existing Direct Booking code treats any earlier checkout as reduced nights.
  // Do not silently apply an irreversible no-refund decision to a same-length
  // move when the only matching reason is the frozen REDUCED_NIGHTS restriction.
  if(policy.outcome==="NO_REFUND_DUE"&&proposedNights>=currentNights&&
      policy.nonRefundableReasons.every(x=>x==="REDUCED_NIGHTS")){
    return {...policy,outcome:"HOST_APPROVAL_REQUIRED",requiresHostApproval:true,refundableReductionAmountCents:null,
      nonRefundableReasons:[],reviewReason:"CHECKOUT_EARLIER_WITHOUT_REDUCED_NIGHTS",currentNights,proposedNights};
  }
  return {...policy,currentNights,proposedNights};
}

export async function previewManualReservationDateChangeByHost(input: {
  organizationId: string;
  requestedByRole?: string;
  reservationId: string;
  checkInDate: string;
  checkOutDate: string;
}, dependencies: ManualReservationDateChangeDependencies = defaultDependencies) {
  const prepared = await prepareManualReservationDateChange(input, dependencies);
  const nights = Number((prepared.pricing as any).nights ?? 0);
  const currencyMatches=String(prepared.reservation.currency).toLowerCase()===prepared.currency;
  const difference=prepared.currentTotal==null?null:Math.round((prepared.proposedTotal-prepared.currentTotal)*100);
  const reduction=classifyManualReduction(prepared);
  // The quote is never permission to charge, refund, or change dates.
  const paymentAction=currencyMatches&&difference===0&&(!prepared.paidViaStripe||Number(prepared.reservation.amountCollected)===prepared.currentTotal)?"NO_PAYMENT_REQUIRED":
    currencyMatches&&difference!==null&&difference>0&&prepared.currency==="usd"&&manualPaymentIssuanceEnabledForProperty(prepared.reservation.propertyId)
      ?"ADDITIONAL_PAYMENT_REQUIRED":"PRICE_CHANGE_REVIEW_REQUIRED";

  return {
    ok: true,
    preview: {
      reservationUpdatedAt: prepared.reservation.updatedAt.toISOString(),
      current: {
        checkIn: prepared.reservation.checkIn.toISOString(),
        checkOut: prepared.reservation.checkOut.toISOString(),
        totalAmount: prepared.currentTotal,
        currency: prepared.currency,
      },
      proposed: {
        checkIn: prepared.proposedCheckIn.toISOString(),
        checkOut: prepared.proposedCheckOut.toISOString(),
        nights,
        totalAmount: prepared.proposedTotal,
        currency: prepared.currency,
      },
      difference: prepared.currentTotal == null ? null : roundMoney(prepared.proposedTotal - prepared.currentTotal),
      ...(prepared.paidViaStripe ? { paymentHandledOutsidePinGo: false } : { paymentHandledOutsidePinGo: true }),
      ...(prepared.paidViaStripe ? { paymentAction, ...(reduction?{reductionPolicy:reduction}: {}) } : {}),
    },
  };
}

export async function changeManualReservationDatesByHost(input: {
  organizationId: string;
  requestedByRole?: string;
  reservationId: string;
  checkInDate: string;
  checkOutDate: string;
  requestedByUserId: string;
  expectedReservationUpdatedAt: string;
  expectedProposedTotalAmount: number;
}, dependencies: ManualReservationDateChangeDependencies = defaultDependencies) {
  if (!input.expectedReservationUpdatedAt || !Number.isFinite(Number(input.expectedProposedTotalAmount))) {
    throw new ManualReservationDateChangeError("DATE_CHANGE_PREVIEW_REQUIRED", "Review the proposed reservation change before confirming.", 409);
  }

  const prepared = await prepareManualReservationDateChange(input, dependencies);

  if (prepared.reservation.updatedAt.toISOString() !== input.expectedReservationUpdatedAt) {
    throw reservationChangedReviewRequired();
  }

  if (roundMoney(Number(input.expectedProposedTotalAmount)) !== prepared.proposedTotal) {
    throw new ManualReservationDateChangeError("PRICING_CHANGED_REVIEW_REQUIRED", "Pricing changed after the preview. Review the updated total before confirming.", 409, {
      proposedTotalAmount: prepared.proposedTotal,
      currency: prepared.currency,
    });
  }

  if (prepared.paidViaStripe && (Number(prepared.reservation.amountCollected)!==prepared.currentTotal || prepared.currentTotal!==prepared.proposedTotal ||
      String(prepared.reservation.currency).toLowerCase()!==prepared.currency))
    throw new ManualReservationDateChangeError("MANUAL_STRIPE_PAYMENT_DATE_CHANGE_REQUIRED",
      "The price changed. The original reservation and payment remain unchanged.",409);
  const requestedAt = dependencies.now();
  const previous = { checkIn: prepared.reservation.checkIn, checkOut: prepared.reservation.checkOut, status: "ACTIVE" as const };
  const pricingBreakdown = JSON.parse(JSON.stringify({
    ...(prepared.paidViaStripe ? prepared.pricing : {}),
    source: "MANUAL_RESERVATION_DATE_CHANGE",
    pricingSource: "PIN_GO_PRICING_ENGINE",
    ...(prepared.paidViaStripe ? { paymentHandledOutsidePinGo: false } : { paymentHandledOutsidePinGo: true }),
    nights: (prepared.pricing as any).nights ?? null,
    nightlyRates: (prepared.pricing as any).nightlyRates ?? [],
    nightlySubtotal: (prepared.pricing as any).nightlySubtotal ?? null,
    cleaningFee: (prepared.pricing as any).cleaningFee ?? 0,
    amenitiesTotal: (prepared.pricing as any).amenitiesTotal ?? 0,
    taxesTotal: (prepared.pricing as any).taxesTotal ?? 0,
    taxableSubtotal: (prepared.pricing as any).taxableSubtotal ?? null,
    ...manualDiscountBreakdownFields(prepared.pricing),
    previousTotalAmount: prepared.currentTotal,
    totalAmount: prepared.proposedTotal,
    totalAmountCents: Math.round(prepared.proposedTotal * 100),
    currency: prepared.currency,
    calculatedAt: requestedAt.toISOString(),
    requestedByUserId: input.requestedByUserId,
  }));

  const updated = await runIngestTransaction(dependencies.prisma, "MANUAL", async (tx) => {
    if (prepared.paidViaStripe) {
      await tx.$queryRaw`SELECT "id" FROM "Reservation" WHERE "id"=${prepared.reservation.id} FOR UPDATE`;
      const current=await tx.reservation.findUnique({where:{id:prepared.reservation.id}});
      if(!current||current.updatedAt.getTime()!==prepared.reservation.updatedAt.getTime())throw reservationChangedReviewRequired();
      await assertPaidManualDateChangeState(tx,current,input.organizationId,dependencies.now());
    }
    const availability = await dependencies.checkAvailability({ propertyId: prepared.reservation.propertyId,
      checkIn: prepared.proposedCheckIn, checkOut: prepared.proposedCheckOut,
      excludeReservationId: prepared.reservation.id }, tx);
    if (!availability.available) throw new ManualReservationDateChangeError("RESERVATION_DATE_CHANGE_CONFLICT",
      "The proposed dates are no longer available. Review the reservation dates.", 409, availability.conflict);
    const fencedUpdate = await tx.reservation.updateMany({
      where: {
        id: prepared.reservation.id,
        updatedAt: prepared.reservation.updatedAt,
        status: ReservationStatus.ACTIVE,
        source: prepared.reservation.source,
        property: { organizationId: input.organizationId },
      },
      data: {
        checkIn: prepared.proposedCheckIn,
        checkOut: prepared.proposedCheckOut,
        totalAmount: prepared.proposedTotal,
        currency: prepared.currency,
        pricingBreakdown,
        ...(prepared.paidViaStripe ? {
          lastReconciledCheckIn:prepared.reservation.lastReconciledCheckIn??prepared.reservation.checkIn,
          lastReconciledCheckOut:prepared.reservation.lastReconciledCheckOut??prepared.reservation.checkOut,
          lastHardwareSyncAt:null,
          // Same expiry rule as the existing guest-reservation modification.
          guestTokenExpiresAt:new Date(prepared.proposedCheckOut.getTime()+48*60*60*1000),
        } : {}),
      },
    });

    if (fencedUpdate.count !== 1) {
      throw reservationChangedReviewRequired();
    }

    const row = await tx.reservation.findUnique({
      where: { id: prepared.reservation.id },
      select: { id: true, reservationNumber: true, checkIn: true, checkOut: true, totalAmount: true, currency: true },
    });

    if (!row) {
      throw reservationChangedReviewRequired();
    }

    if (prepared.reservation.property.distributionEnabled === true && prepared.reservation.property.distributionStatus === "ACTIVE") {
      await dependencies.persistChannexIntent({
        db: tx,
        organizationId: prepared.reservation.property.organizationId,
        propertyId: prepared.reservation.propertyId,
        reservationId: prepared.reservation.id,
        previous,
        current: { checkIn: row.checkIn, checkOut: row.checkOut, status: "ACTIVE" },
        propertyTimezone: prepared.timezone,
        todayDateKey: formatInTimeZone(requestedAt, prepared.timezone, "yyyy-MM-dd"),
        now: requestedAt,
        coalesceMs: 0,
      });
    }
    return row;
  });

  await dependencies.reconcile(prepared.reservation.id);

  return {
    ok: true,
    reservation: {
      id: updated.id,
      reservationNumber: updated.reservationNumber,
      checkIn: updated.checkIn.toISOString(),
      checkOut: updated.checkOut.toISOString(),
      totalAmount: Number(updated.totalAmount ?? prepared.proposedTotal),
      currency: updated.currency ?? prepared.currency,
    },
    pricing: {
      currentTotalAmount: prepared.currentTotal,
      proposedTotalAmount: prepared.proposedTotal,
      difference: prepared.currentTotal == null ? null : roundMoney(prepared.proposedTotal - prepared.currentTotal),
      currency: prepared.currency,
      ...(prepared.paidViaStripe ? { paymentHandledOutsidePinGo: false } : { paymentHandledOutsidePinGo: true }),
    },
  };
}


// Reuse the existing payment-link store, hold, and provider verification.
// The authenticated Dashboard payment route exposes this only behind the
// existing manual Stripe feature gate; multi-charge cancellation is tested.
export async function startPaidManualDateIncreaseByHost(input:{
 organizationId:string;requestedByRole:string;expectedPropertyId?:string;reservationId:string;checkInDate:string;checkOutDate:string;
 expectedReservationUpdatedAt:string;expectedProposedTotalAmount:number;clientRequestId:string;
},ports:Ports,dependencies:ManualReservationDateChangeDependencies=defaultDependencies,balanceProvider?:{stripe:BalanceStripe;live:boolean}){
 if(!["ORG_ADMIN","ADMIN","PLATFORM_ADMIN"].includes(input.requestedByRole)||!/^[-a-zA-Z0-9_]{8,100}$/.test(input.clientRequestId))
   throw Error("PROPERTY_NOT_AUTHORIZED");
 const prior=await dependencies.prisma.$queryRawUnsafe('SELECT * FROM "ManualReservationPaymentRequest" WHERE "organizationId"=$1 AND "clientRequestId"=$2',input.organizationId,input.clientRequestId) as StoredRequest[];
 if(prior.length){
  const q=prior[0].quote as {baseUpdatedAt:string;checkInDateKey:string;checkOutDateKey:string;proposedTotalCents:number};
  if(prior[0].targetReservationId!==input.reservationId||(input.expectedPropertyId&&prior[0].propertyId!==input.expectedPropertyId)||q.baseUpdatedAt!==input.expectedReservationUpdatedAt||q.checkInDateKey!==input.checkInDate||
     q.checkOutDateKey!==input.checkOutDate||q.proposedTotalCents!==Math.round(input.expectedProposedTotalAmount*100))throw Error("IDEMPOTENCY_CONFLICT");
  return prior[0];
 }
 const p=await prepareManualReservationDateChange(input,dependencies);
 if(!p.paidViaStripe||p.currentTotal==null||p.currency!=="usd"||p.proposedTotal<=p.currentTotal||
   p.reservation.updatedAt.toISOString()!==input.expectedReservationUpdatedAt||
   p.proposedTotal!==roundMoney(input.expectedProposedTotalAmount))throw Error("DATE_CHANGE_SCOPE_MISMATCH");
 const original=(await dependencies.prisma.$queryRawUnsafe('SELECT * FROM "ManualReservationPaymentRequest" WHERE "id"=$1 AND "reservationId"=$2 AND "organizationId"=$3 AND "state"=\'CONFIRMED\'',p.reservation.externalId,p.reservation.id,input.organizationId))[0] as StoredRequest;
 if(!original)throw Error("DATE_CHANGE_SCOPE_MISMATCH");
 const adjusted=Number(p.reservation.amountCollected)!==p.currentTotal;
 const basis=adjusted?await settledBasisForReservation(dependencies.prisma,p.reservation,input.organizationId):null;
 if(adjusted){
  if(!basis||!balanceProvider)throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
  const liveBalance=await readVerifiedManualPaymentBalance(dependencies.prisma,balanceProvider.stripe,{organizationId:input.organizationId,reservationId:p.reservation.id,live:balanceProvider.live});
  if(!matchesSettledProviderBalance(basis,liveBalance,{reservationId:p.reservation.id,organizationId:input.organizationId,accountId:original.accountId,currency:p.currency,version:input.expectedReservationUpdatedAt}))throw Error("MANUAL_STRIPE_PAYMENT_BALANCE_REVIEW_REQUIRED");
 }
 const old=original.quote as Record<string,any>,locale=p.reservation.preferredLanguage==="es"?"es":"en";
 const delta=Math.round((p.proposedTotal-p.currentTotal)*100),originalTotalCents=Math.round(p.currentTotal*100),proposedTotalCents=Math.round(p.proposedTotal*100);
 const deadline=Math.min(p.proposedCheckIn.getTime(),p.reservation.checkIn.getTime(),dependencies.now().getTime()+60*60*1000);
 if(deadline-dependencies.now().getTime()<30*60*1000+10000)throw Error("PAYMENT_LINK_WINDOW_UNAVAILABLE");
 const terms=manualPaymentTerms(old.cancellationPolicySnapshot,locale,p.proposedCheckIn);
 const dateNotice=locale==="es"?"Pago adicional. Fechas originales vigentes hasta confirmar pago y disponibilidad.":"Additional payment. Original dates stay valid until payment and availability are confirmed.";
 const combined=dateNotice+"\n"+terms;
 // Policy stays complete next to the pay button; for longer policies the
 // separate Checkout custom field displays the short date notice below it.
 const disclosure=combined.length<=1200?combined:terms;
 const extraDisclosure=combined.length>1200?dateNotice:undefined;
 const quote=JSON.parse(JSON.stringify({...old,guestName:p.reservation.guestName,guestEmail:p.reservation.guestEmail,guestPhone:p.reservation.guestPhone,preferredLanguage:locale,propertyLabel:(locale==="es"?"Cambio de fechas: ":"Date change: ")+old.propertyLabel,
  cancellationPolicyDisclosure:disclosure,...(extraDisclosure?{additionalPaymentDisclosure:extraDisclosure}:{}),checkInDateKey:input.checkInDate,checkOutDateKey:input.checkOutDate,
  pricingBreakdown:{...p.pricing,source:"MANUAL_RESERVATION_DATE_CHANGE",totalAmountCents:proposedTotalCents},
  originalRequestId:original.id,baseUpdatedAt:input.expectedReservationUpdatedAt,originalTotalCents,proposedTotalCents,
  originalCheckIn:p.reservation.checkIn.toISOString(),originalCheckOut:p.reservation.checkOut.toISOString(),...(basis?{settledReductionBasis:basis}:{}),paymentDeadline:new Date(deadline).toISOString()}));
 return startPaymentRequest(dependencies.prisma as DB,ports,{organizationId:input.organizationId,propertyId:p.reservation.propertyId,
  targetReservationId:p.reservation.id,clientRequestId:input.clientRequestId,checkIn:p.proposedCheckIn,checkOut:p.proposedCheckOut,
  amountCents:delta,currency:"usd",quote});
}

// Separate manual-only guest consent endpoint. It never invokes the ordinary
// Direct Booking modification checkout, and never creates a refund. The pending
// review branch does not change dates or money.
export const MANUAL_REDUCTION_SOURCE="MANUAL_STRIPE_GUEST_REDUCTION";
type ReductionInput={guestToken:string;checkInDate:string;checkOutDate:string};
async function guestReductionScope(token:string,deps:ManualReservationDateChangeDependencies){
 if(typeof token!=="string"||!token.trim()||token.length>512)throw Error("MANUAL_REDUCTION_NOT_AVAILABLE");
 const r=await deps.prisma.reservation.findFirst({where:{guestToken:token,guestTokenExpiresAt:{gt:deps.now()}},
   include:{property:{select:{organizationId:true,timezone:true,status:true}}}});
 if(!r||!await verifiedManualStripeLinkReservation(deps.prisma,r,r.property.organizationId)||r.property.status!=="ACTIVE")
   throw Error("MANUAL_REDUCTION_NOT_AVAILABLE");
 return r;
}
export async function manualGuestReductionOptions(token:string,deps:ManualReservationDateChangeDependencies=defaultDependencies,canIssue:(propertyId:string)=>boolean=()=>true){
 const r=await guestReductionScope(token,deps);
 const active=await deps.prisma.reservationModification.findFirst({where:{reservationId:r.id,requestSource:MANUAL_REDUCTION_SOURCE,
   status:{in:["HOST_APPROVAL_REQUIRED","APPLIED"]}},orderBy:{createdAt:"desc"}});
 if(active){const refund=await reductionRefundSummary(deps.prisma,active.id);return {available:false,status:active.status,operationsState:refund?.row.operationsState??await readManualNoRefundOperation(deps.prisma,active.id),refund:refund?{state:refund.state,confirmedCents:refund.confirmed,outstandingCents:refund.outstanding,totalCents:refund.total}:null,currentCheckIn:formatInTimeZone(r.checkIn,r.property.timezone,"yyyy-MM-dd"),
   currentCheckOut:formatInTimeZone(r.checkOut,r.property.timezone,"yyyy-MM-dd"),currentTotalAmount:Number(r.totalAmount),
   amountCollected:Number(r.amountCollected),reviewReference:active.id};}
 await assertPaidManualDateChangeState(deps.prisma,r,r.property.organizationId,deps.now());
 return {available:canIssue(r.propertyId),currentCheckIn:formatInTimeZone(r.checkIn,r.property.timezone,"yyyy-MM-dd"),currentCheckOut:formatInTimeZone(r.checkOut,r.property.timezone,"yyyy-MM-dd"),
   currency:r.currency,currentTotalAmount:Number(r.totalAmount),amountCollected:Number(r.amountCollected)};
}
async function prepareGuestReduction(input:ReductionInput,deps:ManualReservationDateChangeDependencies,canIssue:(propertyId:string)=>boolean){
 const r=await guestReductionScope(input.guestToken,deps);
 if(!canIssue(r.propertyId))throw Error("MANUAL_REDUCTION_NOT_AVAILABLE");
 const prepared=await prepareManualReservationDateChange({organizationId:r.property.organizationId,reservationId:r.id,
   expectedPropertyId:r.propertyId,verifiedGuestToken:input.guestToken,checkInDate:input.checkInDate,checkOutDate:input.checkOutDate},deps);
 const policy=classifyManualReduction(prepared);
 if(!policy||!prepared.frozenPolicy||prepared.currentTotal===null||prepared.proposedTotal<=0||prepared.currency!=="usd")
   throw Error("MANUAL_REDUCTION_ONLY");
 const currentCents=Math.round(prepared.currentTotal*100),proposedCents=Math.round(prepared.proposedTotal*100);
 const terms=manualPaymentTerms(prepared.frozenPolicy,r.preferredLanguage==="es"?"es":"en",prepared.reservation.checkIn);
 const fingerprint=createHash("sha256").update(JSON.stringify({reservationId:r.id,baseUpdatedAt:prepared.reservation.updatedAt.toISOString(),
    checkIn:prepared.proposedCheckIn.toISOString(),checkOut:prepared.proposedCheckOut.toISOString(),currentCents,proposedCents,policy,terms})).digest("hex");
 return {r,prepared,policy,currentCents,proposedCents,terms,fingerprint};
}
export async function previewManualGuestReduction(input:ReductionInput,deps:ManualReservationDateChangeDependencies=defaultDependencies,canIssue:(propertyId:string)=>boolean=()=>true){
 const p=await prepareGuestReduction(input,deps,canIssue);
 return {currentCheckIn:formatInTimeZone(p.r.checkIn,p.prepared.timezone,"yyyy-MM-dd"),currentCheckOut:formatInTimeZone(p.r.checkOut,p.prepared.timezone,"yyyy-MM-dd"),
   proposedCheckIn:input.checkInDate,proposedCheckOut:input.checkOutDate,currentAmount:p.currentCents/100,proposedAmount:p.proposedCents/100,
   amountCollected:Number(p.r.amountCollected),differenceCents:p.proposedCents-p.currentCents,currency:"usd",
   reductionPolicy:p.policy,frozenTerms:p.terms,fingerprint:p.fingerprint};
}
function reductionResult(m:any,replayed:boolean){
 return {status:m.status,reference:m.id,replayed,proposedTotal:Number(m.proposedTotalAmount),
   differenceCents:Math.round(Number(m.amountDifference)*100),refundConfirmedCents:0,
   ...(m.status==="APPLIED"?{checkIn:m.proposedCheckIn.toISOString(),checkOut:m.proposedCheckOut.toISOString(),reconciliationNeedsReview:!!m.failureCode}:{})};
}
export async function confirmManualGuestReduction(input:ReductionInput&{clientRequestId:string;expectedFingerprint:string;acceptNoRefundReduction:boolean},
 deps:ManualReservationDateChangeDependencies=defaultDependencies,canIssue:(propertyId:string)=>boolean=()=>true){
 if(!/^[-a-zA-Z0-9_]{8,100}$/.test(input.clientRequestId)||!/^[a-f0-9]{64}$/.test(input.expectedFingerprint))throw Error("MANUAL_REDUCTION_PREVIEW_REQUIRED");
 const scope=await guestReductionScope(input.guestToken,deps);
 if(!canIssue(scope.propertyId))throw Error("MANUAL_REDUCTION_NOT_AVAILABLE");
 const existing=await deps.prisma.reservationModification.findUnique({where:{reservationId_clientRequestId:{reservationId:scope.id,clientRequestId:input.clientRequestId}}});
 if(existing){
   if(existing.requestSource!==MANUAL_REDUCTION_SOURCE||existing.requestFingerprint!==input.expectedFingerprint||
     (existing.guestConfirmation as any)?.acceptedNoRefundReduction!==input.acceptNoRefundReduction||
     formatInTimeZone(existing.proposedCheckIn,scope.property.timezone,"yyyy-MM-dd")!==input.checkInDate||
     formatInTimeZone(existing.proposedCheckOut,scope.property.timezone,"yyyy-MM-dd")!==input.checkOutDate)throw Error("MANUAL_REDUCTION_PREVIEW_CHANGED");
   return {...reductionResult(existing,true),operationsState:await readManualNoRefundOperation(deps.prisma,existing.id)};
 }
 const p=await prepareGuestReduction(input,deps,canIssue);
 if(p.fingerprint!==input.expectedFingerprint)throw Error("MANUAL_REDUCTION_PREVIEW_CHANGED");
 const noRefund=p.policy.outcome==="NO_REFUND_DUE";
 if(noRefund!==input.acceptNoRefundReduction)throw Error("MANUAL_REDUCTION_EXPLICIT_CONSENT_REQUIRED");
 const now=deps.now(),old=p.prepared.reservation;
 const result=await runIngestTransaction(deps.prisma,"MANUAL",async tx=>{
   await tx.$queryRaw`SELECT "id" FROM "Reservation" WHERE "id"=${p.r.id} FOR UPDATE`;
   const current=await tx.reservation.findUnique({where:{id:p.r.id}});
   if(!current||current.propertyId!==p.r.propertyId||!canIssue(current.propertyId)||current.guestToken!==input.guestToken||!current.guestTokenExpiresAt||current.guestTokenExpiresAt<=deps.now())throw Error("MANUAL_REDUCTION_NOT_AVAILABLE");
   const replay=await tx.reservationModification.findUnique({where:{reservationId_clientRequestId:{reservationId:current.id,clientRequestId:input.clientRequestId}}});
   if(replay){
    if(replay.requestSource!==MANUAL_REDUCTION_SOURCE||replay.requestFingerprint!==p.fingerprint||
      (replay.guestConfirmation as any)?.acceptedNoRefundReduction!==input.acceptNoRefundReduction)throw Error("MANUAL_REDUCTION_PREVIEW_CHANGED");
    return {m:replay,replayed:true};
   }
   if(current.updatedAt.getTime()!==old.updatedAt.getTime()||p.prepared.proposedCheckIn<=deps.now())throw Error("MANUAL_REDUCTION_PREVIEW_CHANGED");
   await assertPaidManualDateChangeState(tx,current,p.r.property.organizationId,deps.now());
   const originalAvailability=await deps.checkAvailability({propertyId:current.propertyId,
      checkIn:p.prepared.proposedCheckIn,checkOut:p.prepared.proposedCheckOut,excludeReservationId:current.id},tx);
   if(!originalAvailability.available)throw Error("DATES_UNAVAILABLE");
   const pricing=JSON.parse(JSON.stringify({...p.prepared.pricing,source:"MANUAL_STRIPE_DATE_REDUCTION",totalAmount:p.proposedCents/100,totalAmountCents:p.proposedCents}));
   const adults=Number.isInteger(current.adults)&&Number(current.adults)>0?Number(current.adults):Math.max(1,Number(current.verificationGuestCount??1));
   const children=Number.isInteger(current.children)&&Number(current.children)>=0?Number(current.children):0;
   const m=await tx.reservationModification.create({data:{
    reservationId:current.id,clientRequestId:input.clientRequestId,requestFingerprint:p.fingerprint,
    status:noRefund?"APPLIED":"HOST_APPROVAL_REQUIRED",requestSource:MANUAL_REDUCTION_SOURCE,requestedBy:"GUEST",
    financialAction:noRefund?"NO_REFUND_DUE_CONFIRMATION_REQUIRED":"REDUCTION_REVIEW_REQUIRED",baseReservationUpdatedAt:current.updatedAt,
    currentCheckIn:current.checkIn,currentCheckOut:current.checkOut,proposedCheckIn:p.prepared.proposedCheckIn,proposedCheckOut:p.prepared.proposedCheckOut,
    currentAdults:adults,proposedAdults:adults,currentChildren:children,proposedChildren:children,
    currentSelectedAmenityIds:current.selectedAmenityIds,proposedSelectedAmenityIds:current.selectedAmenityIds,
    currentPricing:(current.pricingBreakdown??{totalAmount:p.currentCents/100}) as any,proposedPricing:pricing,
    reductionPolicy:p.policy as any,guestConfirmation:{confirmed:true,confirmedAt:now.toISOString(),source:MANUAL_REDUCTION_SOURCE,
      acceptedNoRefundReduction:input.acceptNoRefundReduction,confirmedPreviewFingerprint:p.fingerprint,originalAmountCollectedCents:Math.round(Number(current.amountCollected)*100)},
    currentTotalAmount:p.currentCents/100,proposedTotalAmount:p.proposedCents/100,amountDifference:(p.proposedCents-p.currentCents)/100,
    currency:"usd",stripeConnectedAccountId:current.stripeConnectedAccountId,...(noRefund?{appliedAt:now}:{}),
   }});
   if(noRefund){
     const updated=await tx.reservation.updateMany({where:{id:current.id,status:"ACTIVE",paymentState:"PAID",updatedAt:current.updatedAt},data:{
       checkIn:m.proposedCheckIn,checkOut:m.proposedCheckOut,totalAmount:p.proposedCents/100,pricingBreakdown:pricing,
       guestTokenExpiresAt:new Date(m.proposedCheckOut.getTime()+48*60*60*1000),
       lastReconciledCheckIn:current.lastReconciledCheckIn??current.checkIn,lastReconciledCheckOut:current.lastReconciledCheckOut??current.checkOut,
       lastHardwareSyncAt:null,
       // Gross money and original payment receipt are intentionally untouched.
     }});
     if(updated.count!==1)throw Error("MANUAL_REDUCTION_PREVIEW_CHANGED");
     await tx.$executeRawUnsafe('INSERT INTO "ManualReservationNoRefundActivation" ("modificationId","reservationId") VALUES ($1,$2)',m.id,current.id);
     if(old.property.distributionEnabled&&old.property.distributionStatus==="ACTIVE")await deps.persistChannexIntent({
       db:tx,organizationId:p.r.property.organizationId,propertyId:current.propertyId,reservationId:current.id,
       previous:{checkIn:current.checkIn,checkOut:current.checkOut,status:"ACTIVE"},
       current:{checkIn:m.proposedCheckIn,checkOut:m.proposedCheckOut,status:"ACTIVE"},propertyTimezone:p.prepared.timezone,
       todayDateKey:formatInTimeZone(now,p.prepared.timezone,"yyyy-MM-dd"),now,coalesceMs:0});
   }
   return {m,replayed:false};
 });
 if(noRefund&&!result.replayed){
   const state=await reconcileManualNoRefundOperation(deps.prisma,result.m.id,deps.reconcile);
   return {...reductionResult(result.m,false),reconciliationNeedsReview:state!=="DONE",operationsState:state};
 }
 return reductionResult(result.m,result.replayed);
}

export async function withdrawManualGuestReduction(token:string,reference:string,deps:ManualReservationDateChangeDependencies=defaultDependencies){
 const scope=await guestReductionScope(token,deps);
 return runIngestTransaction(deps.prisma,"MANUAL",async tx=>{
   await tx.$queryRaw`SELECT "id" FROM "Reservation" WHERE "id"=${scope.id} FOR UPDATE`;
   const r=await tx.reservation.findUnique({where:{id:scope.id}});
   if(!r||r.guestToken!==token||!r.guestTokenExpiresAt||r.guestTokenExpiresAt<=deps.now())throw Error("MANUAL_REDUCTION_NOT_AVAILABLE");
   const m=await tx.reservationModification.findFirst({where:{id:reference,reservationId:r.id,requestSource:MANUAL_REDUCTION_SOURCE}});
   if(!m)throw Error("MANUAL_REDUCTION_NOT_AVAILABLE");
   if(m.status==="CANCELLED")return {status:"CANCELLED"};
   if(m.status!=="HOST_APPROVAL_REQUIRED")throw Error("MANUAL_REDUCTION_NOT_WITHDRAWABLE");
   const n=await tx.reservationModification.updateMany({where:{id:m.id,status:"HOST_APPROVAL_REQUIRED"},data:{status:"CANCELLED",cancelledAt:deps.now()}});
   if(n.count!==1)throw Error("MANUAL_REDUCTION_NOT_WITHDRAWABLE");
   return {status:"CANCELLED"};
 });
}
