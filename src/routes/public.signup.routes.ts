import { Router } from "express";
import type { Request, Response } from "express";
import bcrypt from "bcryptjs";
import { PrismaClient, PendingSignupStatus } from "@prisma/client";
import stripe from "../billing/stripe";
import { resolveHaasPrice, assertMonthlyPrice, resolvePlatformPrice } from "../services/signup-pricing.service.js";
import { buildAuthCookie, signAuthToken } from "../lib/auth";
import { validatePasswordPolicy } from "../lib/passwordPolicy";

function getSaasLocksVolumeCouponId(lockQuantity: number): string | undefined {
  if (!Number.isFinite(lockQuantity) || lockQuantity <= 0) {
    return undefined;
  }

  if (lockQuantity >= 25) {
    return process.env.STRIPE_SAAS_LOCKS_20_OFF_COUPON_ID;
  }

  if (lockQuantity >= 10) {
    return process.env.STRIPE_SAAS_LOCKS_15_OFF_COUPON_ID;
  }

  if (lockQuantity >= 5) {
    return process.env.STRIPE_SAAS_LOCKS_10_OFF_COUPON_ID;
  }

  return undefined;
}

const router = Router();
export const signupCheckoutDb = new PrismaClient();
const prisma = signupCheckoutDb;

const APP_URL = process.env.APP_URL ?? "http://localhost:5173";

const STRIPE_PRICE_LOCK_MONTHLY =
  process.env.STRIPE_PRICE_LOCK_MONTHLY ?? "";

const STRIPE_PRICE_LOCK_YEARLY =
  process.env.STRIPE_PRICE_LOCK_YEARLY ?? "";

const STRIPE_PRICE_CONTRACT_24_LOCK =
  process.env.STRIPE_PRICE_CONTRACT_24_LOCK ?? "";

const STRIPE_PRICE_CONTRACT_24_LOCK_1_SMART =
  process.env.STRIPE_PRICE_CONTRACT_24_LOCK_1_SMART ?? "";

const STRIPE_PRICE_CONTRACT_24_LOCK_2_SMART =
  process.env.STRIPE_PRICE_CONTRACT_24_LOCK_2_SMART ?? "";
type BillingInterval = "monthly" | "yearly";

type ContractOption =
  | "standard"
  | "contract_12_lock"
  | "contract_24_lock"
  | "contract_24_lock_1_smart"
  | "contract_24_lock_2_smart";

type SignupCheckoutBody = {
  lang?: string;
  plan?: string;
  email?: string;
  password?: string;
  fullName?: string;
  organizationName?: string;
  phone?: string;
  locks?: number;
  billingInterval?: BillingInterval;
  platformCatalogVersion?: string;
  contractOption?: ContractOption;

  haasSelection?: {
    plan?: string;
    lock?: string;
    smartDevices?: string;
    termMonths?: number;
  };

};

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

function isValidEmail(email: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

router.post("/api/public/signup-checkout", async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as SignupCheckoutBody;

    const email = normalizeEmail(String(body.email ?? ""));
    const password = String(body.password ?? "");
    const fullName = body.fullName?.trim() || null;
    const organizationName = String(body.organizationName ?? "").trim();
    const phone = body.phone?.trim() || null;
    const locks = Number(body.locks ?? 1);
    const selectedPrice = resolveHaasPrice(body.haasSelection, locks, body.billingInterval ?? 'monthly');
    const isPlatformCheckout = body.plan === 'platform';
    if (isPlatformCheckout && (body.haasSelection || (body.billingInterval && !['monthly','yearly'].includes(body.billingInterval)) || (body.contractOption && body.contractOption !== 'standard'))) {
      return res.status(400).json({ok:false,error:'INVALID_PLATFORM_SELECTION'});
    }
    const haasSelection = selectedPrice?.selection ?? body.haasSelection ?? null;
    
    const billingInterval: BillingInterval =
      body.billingInterval === "yearly" ? "yearly" : "monthly";

    const contractOption: ContractOption = selectedPrice ? (selectedPrice.termMonths === 12 ? "contract_12_lock" : "contract_24_lock") :
  body.contractOption === "contract_24_lock" ||
  body.contractOption === "contract_24_lock_1_smart" ||
  body.contractOption === "contract_24_lock_2_smart"
    ? body.contractOption
    : "standard";
    
    const STRIPE_PRICE_HAAS_ESSENTIAL_LOCK_MONTHLY =
      process.env.STRIPE_PRICE_HAAS_ESSENTIAL_LOCK_MONTHLY ?? "";

    const STRIPE_PRICE_HAAS_PRO_LOCK_MONTHLY =
      process.env.STRIPE_PRICE_HAAS_PRO_LOCK_MONTHLY ?? "";

    const STRIPE_PRICE_HAAS_ELITE_LOCK_MONTHLY =
      process.env.STRIPE_PRICE_HAAS_ELITE_LOCK_MONTHLY ?? "";

    const STRIPE_PRICE_HAAS_SMART_1_MONTHLY =
      process.env.STRIPE_PRICE_HAAS_SMART_1_MONTHLY ?? "";

    const STRIPE_PRICE_HAAS_SMART_2_MONTHLY =
      process.env.STRIPE_PRICE_HAAS_SMART_2_MONTHLY ?? "";

    const isHaasCheckout = contractOption !== "standard" && !!haasSelection;

    const lockHaasPriceId =
      haasSelection?.lock === "essential"
        ? STRIPE_PRICE_HAAS_ESSENTIAL_LOCK_MONTHLY
        : haasSelection?.lock === "pro"
          ? STRIPE_PRICE_HAAS_PRO_LOCK_MONTHLY
          : haasSelection?.lock === "elite"
            ? STRIPE_PRICE_HAAS_ELITE_LOCK_MONTHLY
            : "";

const smartHaasPriceId =
  haasSelection?.smartDevices === "1" ||
  haasSelection?.smartDevices === "one"
    ? STRIPE_PRICE_HAAS_SMART_1_MONTHLY
    : haasSelection?.smartDevices === "2" ||
      haasSelection?.smartDevices === "two"
      ? STRIPE_PRICE_HAAS_SMART_2_MONTHLY
      : "";
    
    const platformPrice = resolvePlatformPrice(billingInterval);
    // Never open Checkout with a different amount from the version displayed by the client.
    const currentCatalogVersion = process.env.PLATFORM_PRICING_V2_ENABLED === "true" ? "basic-monthly-v2" : "legacy";
    if (isPlatformCheckout && (body.platformCatalogVersion ?? "legacy") !== currentCatalogVersion) {
      return res.status(409).json({ok:false,error:"PLATFORM_PRICING_CHANGED"});
    }
    const PRICE_ID =
      isPlatformCheckout ? platformPrice.priceId : selectedPrice ? selectedPrice.priceId : isHaasCheckout
        ? lockHaasPriceId
        : contractOption === "contract_24_lock"
          ? STRIPE_PRICE_CONTRACT_24_LOCK
          : contractOption === "contract_24_lock_1_smart"
            ? STRIPE_PRICE_CONTRACT_24_LOCK_1_SMART
            : contractOption === "contract_24_lock_2_smart"
              ? STRIPE_PRICE_CONTRACT_24_LOCK_2_SMART
              : billingInterval === "yearly"
                ? STRIPE_PRICE_LOCK_YEARLY
                : STRIPE_PRICE_LOCK_MONTHLY;

    const lineItems = selectedPrice ? [{price:selectedPrice.priceId,quantity:1}] : isHaasCheckout
      ? [
          {
            price: lockHaasPriceId,
            quantity: 1,
          },
          ...(smartHaasPriceId
            ? [
                {
                 price: smartHaasPriceId,
                 quantity: 1,
               },
             ]
           : []),
        ]
      : [
      {
        price: PRICE_ID,
        quantity: locks,
      },
    ]; 
   
const saasVolumeCouponId =
  !isHaasCheckout && contractOption === "standard"
    ? getSaasLocksVolumeCouponId(locks)
    : undefined;
 
   if (!PRICE_ID) {
      return res.status(500).json({
        ok: false,
        error: "Missing Stripe price for selected subscription",
      });
    }

    if (!email || !isValidEmail(email)) {
      return res.status(400).json({
        ok: false,
        error: "Valid email is required",
      });
    }

    const passwordPolicy = validatePasswordPolicy(password, {
      email,
      fullName,
      organizationName,
    });

    if (!passwordPolicy.ok) {
      return res.status(400).json({
        ok: false,
        error: "WEAK_PASSWORD",
        details: passwordPolicy.errors,
      });
    }

    if (!organizationName) {
      return res.status(400).json({
        ok: false,
        error: "Organization name is required",
      });
    }

    if (!Number.isInteger(locks) || locks < 1) {
      return res.status(400).json({
        ok: false,
        error: "Locks must be >= 1",
      });
    }

    if (selectedPrice || isPlatformCheckout) {
      assertMonthlyPrice(await stripe.prices.retrieve(PRICE_ID), selectedPrice?.amount ?? platformPrice.amount, billingInterval === "yearly" ? "year" : "month");
    }

    const existingUser = await prisma.dashboardUser.findUnique({
      where: { email },
      select: { id: true },
    });

    if (existingUser) {
      return res.status(409).json({
        ok: false,
        error: "Account already exists",
      });
    }

    const passwordHash = await bcrypt.hash(password.trim(), 10);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const pendingSignup = await prisma.pendingSignup.create({
      data: {
        email,
        passwordHash,
        fullName,
        organizationName,
        phone,
        requestedLocks: locks,
        stripePriceId: PRICE_ID,
       

        metadata: haasSelection
          ? {
              haasSelection,
              contractOption,
            }
          : null,
       

        status: PendingSignupStatus.PENDING,
        expiresAt,
      },
    });

    const customer = await stripe.customers.create({
      email,
      name: fullName ?? organizationName,
      phone: phone ?? undefined,
      metadata: {
        pendingSignupId: pendingSignup.id,
        contractOption,

        haasPlan: haasSelection?.plan ?? "",
        haasLock: haasSelection?.lock ?? "",
        haasSmartDevices: haasSelection?.smartDevices ?? "",
        haasTermMonths: String(selectedPrice?.termMonths ?? ""),
      },
    });

const session = await stripe.checkout.sessions.create({
  mode: "subscription",
  customer: customer.id,
  locale: body.lang === "en" ? "en" : "es",
  ...((selectedPrice || isPlatformCheckout) ? {automatic_tax:{enabled:true},billing_address_collection:"required" as const,customer_update:{address:"auto" as const}} : {}),
  ...(selectedPrice ? {custom_text:{submit:{message: body.lang === "en" ? `Monthly payment. ${selectedPrice.termMonths}-month agreement. Includes Pin&Go and hardware rental.` : `Pago mensual. Contrato de ${selectedPrice.termMonths} meses. Incluye Pin&Go y el alquiler del hardware.`}}} : {}),
  line_items: lineItems,
  discounts: saasVolumeCouponId
    ? [{ coupon: saasVolumeCouponId }]
    : undefined,
      success_url: `${APP_URL}/signup/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${APP_URL}/signup/cancel`,
      subscription_data: {
       metadata: {
         pendingSignupId: pendingSignup.id,
         contractOption,

         haasPlan: haasSelection?.plan ?? "",
         haasLock: haasSelection?.lock ?? "",
         haasSmartDevices: haasSelection?.smartDevices ?? "",
         haasTermMonths: String(selectedPrice?.termMonths ?? ""),
       },

      },
     metadata: {
       pendingSignupId: pendingSignup.id,
       contractOption,

       haasPlan: haasSelection?.plan ?? "",
       haasLock: haasSelection?.lock ?? "",
       haasSmartDevices: haasSelection?.smartDevices ?? "",
       haasTermMonths: String(selectedPrice?.termMonths ?? ""),
      },
    });

    await prisma.pendingSignup.update({
      where: { id: pendingSignup.id },
      data: {
        stripeCustomerId: customer.id,
        stripeCheckoutSessionId: session.id,
        status: PendingSignupStatus.CHECKOUT_CREATED,
      },
    });

    return res.json({
      ok: true,
      url: session.url,
    });
  } catch (error: any) {
    if (error?.message === 'INVALID_HAAS_SELECTION') return res.status(400).json({ok:false,error:error.message});
    console.error("signup-checkout error:", { code: "SIGNUP_CHECKOUT_FAILED" });
    return res.status(500).json({
      ok: false,
      error: "Unable to start signup checkout",
    });
  }
});

export default router;
