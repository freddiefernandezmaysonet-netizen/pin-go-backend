import { PrismaClient } from "@prisma/client";
import type { DecisionStep } from "../apms/decision-types";
import { createRevenueAuditEntry } from "../apms/revenue-audit.mapper";

type PricingDecisionStep = DecisionStep<number>;

const prisma = new PrismaClient();

type CalculateDirectBookingPricingInput = {
  propertyId: string;
  checkIn: Date;
  checkOut: Date;
  selectedAmenityIds?: string[];
  excludeReservationId?: string;
  includeAuditEntries?: boolean;
  includeOccupancyDetails?: boolean;
  // Public booking already knows these property-local calendar days.
  stayDateKeys?: { checkIn: string; checkOut: string };
};

function toMoney(value: unknown) {
  const number = Number(value ?? 0);
  return Math.round(number * 100) / 100;
}

function createPricingDecisionStep(input: {
  rule: string;
  label: string;
  previousRate: number;
  newRate: number;
  adjustmentPercent?: number | null;
}): DecisionStep<number> {
  const previousRate = toMoney(input.previousRate);
  const newRate = toMoney(input.newRate);

  return {
    engine: "Revenue",
    rule: input.rule,
    label: input.label,
    previousValue: previousRate,
    newValue: newRate,
    adjustment: toMoney(newRate - previousRate),
    adjustmentPercent: input.adjustmentPercent ?? null,
    confidence: 100,
    applied: newRate !== previousRate,
    status: newRate !== previousRate ? "APPLIED" : "SKIPPED",
    timestamp: new Date(),
    metadata: {
      previousRate,
      newRate,
    },
  };
}

export function propertyDayOrdinal(now: Date, timezone: string | null) {
  const defaultTimezone = "America/Puerto_Rico";
  const formatter = (timeZone: string) =>
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });

  let localFormatter: Intl.DateTimeFormat;
  try {
    localFormatter = formatter(timezone?.trim() || defaultTimezone);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    localFormatter = formatter(defaultTimezone);
  }
  const parts = localFormatter.formatToParts(now);
  const part = (type: string) => Number(parts.find((value) => value.type === type)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"));
}

type PricingDependencies = {
  db: Pick<PrismaClient, "property" | "reservation" | "propertyBlockedDate">;
  now: () => Date;
};

export function calculateDirectBookingPricing(input: CalculateDirectBookingPricingInput) {
  return calculateDirectBookingPricingWithDependencies(input);
}

export async function calculateDirectBookingPricingWithDependencies(
  input: CalculateDirectBookingPricingInput,
  { db = prisma, now = () => new Date() }: Partial<PricingDependencies> = {},
) {
  const pricingTime = now();
  const nightRangeStart = input.stayDateKeys
    ? new Date(`${input.stayDateKeys.checkIn}T00:00:00.000Z`)
    : input.checkIn;
  const nightRangeEnd = input.stayDateKeys
    ? new Date(`${input.stayDateKeys.checkOut}T00:00:00.000Z`)
    : input.checkOut;
  const selectedAmenityIds = new Set(input.selectedAmenityIds ?? []);

  const foundProperty = await db.property.findUnique({
    where: { id: input.propertyId },
    select: {
      id: true,
      timezone: true,
      baseNightlyRate: true,
      minimumNightlyRate: true,
      maximumNightlyRate: true,
      dynamicPricingEnabled: true,
      seasonalPricingEnabled: true,
      holidayPricingEnabled: true,
      weekendMarkupPercent: true,
      leadTimePricingEnabled: true,
      leadTimeLastMinuteDays: true,
      leadTimeLastMinutePercent: true,
      occupancyPricingEnabled: true,
      occupancyLookaheadDays: true,
      occupancyLowThresholdPercent: true,
      occupancyLowAdjustmentPercent: true,
      occupancyHighThresholdPercent: true,
      occupancyHighAdjustmentPercent: true,
      cleaningFee: true,
      amenities: {
        where: { isActive: true },
        select: {
          id: true,
          name: true,
          description: true,
          chargeMode: true,
          feeType: true,
          amount: true,
        },
        orderBy: { name: "asc" },
      },
      taxes: {
        where: { isActive: true },
        select: {
          id: true,
          name: true,
          percentage: true,
        },
        orderBy: { name: "asc" },
      },
    
    nightlyRates: {
  where: {
    date: {
      gte: startOfUtcDay(nightRangeStart),
      lt: startOfUtcDay(nightRangeEnd),
    },
  },
  
 select: {
    date: true,
    rate: true,
    reason: true,
  },
},

seasons: {
  where: {
    isActive: true,
  },
  select: {
    name: true,
    startMonth: true,
    startDay: true,
    endMonth: true,
    endDay: true,
    adjustmentPercent: true,
    source: true,
  },
},

holidayPricings: {
  where: {
    isActive: true,
  },
  select: {
    name: true,
    startMonth: true,
    startDay: true,
    endMonth: true,
    endDay: true,
    adjustmentPercent: true,
    source: true,
  },
},

    },
  });

  if (!foundProperty) {
    throw new Error("DIRECT_BOOKING_PROPERTY_NOT_FOUND");
  }
  const property = foundProperty;

  if (!property.baseNightlyRate) {
    throw new Error("Property is missing baseNightlyRate");
  }

  const nights = Math.ceil(
    (nightRangeEnd.getTime() - nightRangeStart.getTime()) /
      (1000 * 60 * 60 * 24)
  );

  if (!Number.isFinite(nights) || nights <= 0) {
    throw new Error("Invalid number of nights");
  }

  const fallbackNightlyRate = toMoney(property.baseNightlyRate);
 const minimumNightlyRate =
  property.minimumNightlyRate != null ? toMoney(property.minimumNightlyRate) : null;

const maximumNightlyRate =
  property.maximumNightlyRate != null ? toMoney(property.maximumNightlyRate) : null;

const dynamicPricingEnabled = Boolean(property.dynamicPricingEnabled);
const weekendMarkupPercent =
  property.weekendMarkupPercent != null
    ? toMoney(property.weekendMarkupPercent)
    : 0;

const occupancyPricingEnabled = Boolean(property.occupancyPricingEnabled);

const occupancyLookaheadDays =
  property.occupancyLookaheadDays != null
    ? Number(property.occupancyLookaheadDays)
    : 30;

const occupancyLowThresholdPercent =
  property.occupancyLowThresholdPercent != null
    ? toMoney(property.occupancyLowThresholdPercent)
    : null;

const occupancyLowAdjustmentPercent =
  property.occupancyLowAdjustmentPercent != null
    ? toMoney(property.occupancyLowAdjustmentPercent)
    : null;

const occupancyHighThresholdPercent =
  property.occupancyHighThresholdPercent != null
    ? toMoney(property.occupancyHighThresholdPercent)
    : null;

const occupancyHighAdjustmentPercent =
  property.occupancyHighAdjustmentPercent != null
    ? toMoney(property.occupancyHighAdjustmentPercent)
    : null;

const leadTimePricingEnabled = Boolean(property.leadTimePricingEnabled);

const leadTimeLastMinuteDays =
  property.leadTimeLastMinuteDays != null
    ? Number(property.leadTimeLastMinuteDays)
    : 3;

const leadTimeLastMinutePercent =
  property.leadTimeLastMinutePercent != null
    ? toMoney(property.leadTimeLastMinutePercent)
    : 0;

function isWeekendNight(date: Date) {
  const day = date.getUTCDay();
  return day === 5 || day === 6;
}

function applyWeekendRule(rate: number, date: Date) {
  if (!dynamicPricingEnabled) return rate;
  if (weekendMarkupPercent <= 0) return rate;
  if (!isWeekendNight(date)) return rate;

  return toMoney(rate * (1 + weekendMarkupPercent / 100));
}

function createWeekendDecision(
  rate: number,
  date: Date
): PricingDecisionStep | null {
  if (!dynamicPricingEnabled) return null;
  if (weekendMarkupPercent <= 0) return null;
  if (!isWeekendNight(date)) return null;

  const newRate = toMoney(rate * (1 + weekendMarkupPercent / 100));

  return createPricingDecisionStep({
    rule: "WEEKEND_RULE",
    label: "Weekend Boost",
    previousRate: rate,
    newRate,
    adjustmentPercent: weekendMarkupPercent,
  });
}

// Stay nights are UTC-encoded civil dates; only the clock is converted to local time.
const leadTimeToday =
  dynamicPricingEnabled && leadTimePricingEnabled &&
  Number.isFinite(leadTimeLastMinuteDays) && leadTimeLastMinuteDays > 0 &&
  leadTimeLastMinutePercent !== 0
    ? propertyDayOrdinal(pricingTime, property.timezone)
    : null;

function createLeadTimeDecision(
  rate: number,
  date: Date
): PricingDecisionStep | null {
  if (leadTimeToday === null) return null;

  const daysBeforeArrival =
    (date.getTime() - leadTimeToday) / (1000 * 60 * 60 * 24);

  if (daysBeforeArrival < 0 || daysBeforeArrival >= leadTimeLastMinuteDays) {
    return null;
  }

  const newRate = toMoney(rate * (1 + leadTimeLastMinutePercent / 100));

  return createPricingDecisionStep({
    rule: "LEAD_TIME_RULE",
    label: "Lead Time",
    previousRate: rate,
    newRate,
    adjustmentPercent: leadTimeLastMinutePercent,
  });
}

// Dates in the calendar are date keys. Only "today" depends on the property clock.
const occupancyEnabled = dynamicPricingEnabled && occupancyPricingEnabled &&
  Number.isInteger(occupancyLookaheadDays) && occupancyLookaheadDays > 0;
// Pilot releases keep the deployed calculation for non-enrolled properties.
const enrolled = process.env.OCCUPANCY_RATE_PROPERTY_IDS?.split(",")
  .some(value => value.trim() === input.propertyId) ?? false;
async function legacyOccupancy() {
  const occupancyReservations = await db.reservation.findMany({
    where: {
      propertyId: input.propertyId,
      status: "ACTIVE",
      ...(input.excludeReservationId
        ? { id: { not: input.excludeReservationId } }
        : {}),
      checkIn: {
        lt: startOfUtcDay(input.checkOut),
      },
      checkOut: {
        gt: startOfUtcDay(input.checkIn),
      },
    },
    select: {
      checkIn: true,
      checkOut: true,
    },
  });
  
  function getOccupancyPercent() {
    if (!Number.isFinite(occupancyLookaheadDays) || occupancyLookaheadDays <= 0) {
      return null;
    }
  
    const today = startOfUtcDay(new Date());
    const lookaheadEnd = addDays(today, occupancyLookaheadDays);
  
    const occupiedDates = new Set<string>();
  
    for (const reservation of occupancyReservations) {
      const start = startOfUtcDay(reservation.checkIn);
      const end = startOfUtcDay(reservation.checkOut);
  
      for (
        let cursor = start;
        cursor < end && cursor < lookaheadEnd;
        cursor = addDays(cursor, 1)
      ) {
        if (cursor >= today) {
          occupiedDates.add(toDateKey(cursor));
        }
      }
    }
  
    return toMoney((occupiedDates.size / occupancyLookaheadDays) * 100);
  }
  
  return getOccupancyPercent();
}
const previousPercent = !enrolled && occupancyEnabled ? await legacyOccupancy() : null;
const today = enrolled && occupancyEnabled ? new Date(propertyDayOrdinal(pricingTime, property.timezone)) : null;
const windowEnd = today && addDays(today, occupancyLookaheadDays);
const stayStart = startOfUtcDay(nightRangeStart);
const stayEnd = addDays(stayStart, nights);
const occupiedByMonth = new Map<string, Set<string>>();

if (today && windowEnd) {
  // Dashboard explanations also show the month outside the adjustment window.
  const from = input.includeOccupancyDetails || stayStart >= today ? stayStart : today;
  const until = input.includeOccupancyDetails || stayEnd <= windowEnd ? stayEnd : windowEnd;
  if (from < until) {
    const first = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
    const lastNight = addDays(until, -1);
    const after = new Date(Date.UTC(lastNight.getUTCFullYear(), lastNight.getUTCMonth() + 1, 1));
    const reservations = await db.reservation.findMany({
      where: {
        propertyId: input.propertyId,
        status: "ACTIVE",
        ...(input.excludeReservationId ? { id: { not: input.excludeReservationId } } : {}),
        checkIn: { lt: after },
        checkOut: { gt: first },
      },
      select: { checkIn: true, checkOut: true },
    });
    for (const reservation of reservations) {
      const start = startOfUtcDay(reservation.checkIn);
      const end = startOfUtcDay(reservation.checkOut);
      for (let day = start < first ? first : start; day < end && day < after; day = addDays(day, 1)) {
        const key = toDateKey(day);
        const month = key.slice(0, 7);
        const booked = occupiedByMonth.get(month) ?? new Set<string>();
        booked.add(key);
        occupiedByMonth.set(month, booked);
      }
    }
  }
}

function occupancyForNight(date: Date) {
  if (!today || !windowEnd) return null;
  const inWindow = date >= today && date < windowEnd;
  if (!inWindow && !input.includeOccupancyDetails) return null;
  const month = toDateKey(date).slice(0, 7);
  const booked = occupiedByMonth.get(month)?.size ?? 0;
  const days = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  // Same whole percentage as Property Calendar. Blocks are not reservations.
  return {
    month, booked, days, percent: Math.round((booked / days) * 100),
    inWindow, windowDays: occupancyLookaheadDays,
    low: occupancyLowThresholdPercent, high: occupancyHighThresholdPercent,
  };
}

function isDateInSeason(date: Date, season: {
  startMonth: number;
  startDay: number;
  endMonth: number;
  endDay: number;
}) {
  const monthDay = (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
  const startMonthDay = season.startMonth * 100 + season.startDay;
  const endMonthDay = season.endMonth * 100 + season.endDay;

  if (startMonthDay <= endMonthDay) {
    return monthDay >= startMonthDay && monthDay <= endMonthDay;
  }

  return monthDay >= startMonthDay || monthDay <= endMonthDay;
}

function getSeasonForDate(date: Date) {
  const matchingSeasons = property.seasons.filter((season) =>
    isDateInSeason(date, season)
  );

  if (matchingSeasons.length === 0) return null;

  return matchingSeasons.sort((a, b) => {
    return (
      Math.abs(Number(b.adjustmentPercent)) -
      Math.abs(Number(a.adjustmentPercent))
    );
  })[0];
}

function getHolidayForDate(date: Date) {
  const matchingHolidays = property.holidayPricings.filter((holiday) =>
    isDateInSeason(date, holiday)
  );

  if (matchingHolidays.length === 0) return null;

  return matchingHolidays.sort((a, b) => {
    return (
      Math.abs(Number(b.adjustmentPercent)) -
      Math.abs(Number(a.adjustmentPercent))
    );
  })[0];
}

function applySeasonalRule(rate: number, date: Date) {
  if (!dynamicPricingEnabled) return rate;
  if (!property.seasonalPricingEnabled) return rate;

  const season = getSeasonForDate(date);

  if (!season) return rate;

  return toMoney(rate * (1 + Number(season.adjustmentPercent) / 100));
}

function createSeasonalDecision(rate: number, date: Date): PricingDecisionStep | null {
  if (!dynamicPricingEnabled) return null;
  if (!property.seasonalPricingEnabled) return null;

  const season = getSeasonForDate(date);

  if (!season) return null;

  const percent = Number(season.adjustmentPercent);
  const newRate = toMoney(rate * (1 + percent / 100));

  return createPricingDecisionStep({
    rule: "SEASONAL_RULE",
    label: season.name || "Seasonal Pricing",
    previousRate: rate,
    newRate,
    adjustmentPercent: percent,
  });
}

function applyHolidayRule(rate: number, date: Date) {
  if (!dynamicPricingEnabled) return rate;
  if (!property.holidayPricingEnabled) return rate;

  const holiday = getHolidayForDate(date);

  if (!holiday) return rate;

  return toMoney(rate * (1 + Number(holiday.adjustmentPercent) / 100));
}

function createHolidayDecision(rate: number, date: Date): PricingDecisionStep | null {
  if (!dynamicPricingEnabled) return null;
  if (!property.holidayPricingEnabled) return null;

  const holiday = getHolidayForDate(date);

  if (!holiday) return null;

  const percent = Number(holiday.adjustmentPercent);
  const newRate = toMoney(rate * (1 + percent / 100));

  return createPricingDecisionStep({
    rule: "HOLIDAY_RULE",
    label: holiday.name || "Holiday Pricing",
    previousRate: rate,
    newRate,
    adjustmentPercent: percent,
  });
}

function createOccupancyDecision(rate: number, occupancyPercent: number | null): PricingDecisionStep | null {
  if (!dynamicPricingEnabled) return null;
  if (!occupancyPricingEnabled) return null;
  if (occupancyPercent === null) return null;

  if (
    occupancyLowThresholdPercent !== null &&
    occupancyLowAdjustmentPercent !== null &&
    occupancyPercent <= occupancyLowThresholdPercent
  ) {
    const newRate = toMoney(rate * (1 + occupancyLowAdjustmentPercent / 100));

    return createPricingDecisionStep({
      rule: "OCCUPANCY_LOW_RULE",
      label: "Low Occupancy",
      previousRate: rate,
      newRate,
      adjustmentPercent: occupancyLowAdjustmentPercent,
    });
  }

  if (
    occupancyHighThresholdPercent !== null &&
    occupancyHighAdjustmentPercent !== null &&
    occupancyPercent >= occupancyHighThresholdPercent
  ) {
    const newRate = toMoney(rate * (1 + occupancyHighAdjustmentPercent / 100));

    return createPricingDecisionStep({
      rule: "OCCUPANCY_HIGH_RULE",
      label: "High Occupancy",
      previousRate: rate,
      newRate,
      adjustmentPercent: occupancyHighAdjustmentPercent,
    });
  }

  return null;
}

function getPricingBoundsResult(rate: number): {
  rate: number;
  rule: "MINIMUM_NIGHTLY_RATE" | "MAXIMUM_NIGHTLY_RATE" | null;
  label: string | null;
} {
  let boundedRate = toMoney(rate);
  let rule: "MINIMUM_NIGHTLY_RATE" | "MAXIMUM_NIGHTLY_RATE" | null = null;
  let label: string | null = null;

  if (minimumNightlyRate !== null && boundedRate < minimumNightlyRate) {
    boundedRate = minimumNightlyRate;
    rule = "MINIMUM_NIGHTLY_RATE";
    label = "Minimum Nightly Rate";
  }

  if (maximumNightlyRate !== null && boundedRate > maximumNightlyRate) {
    boundedRate = maximumNightlyRate;
    rule = "MAXIMUM_NIGHTLY_RATE";
    label = "Maximum Nightly Rate";
  }

  return {
    rate: boundedRate,
    rule,
    label,
  };
}

function applyPricingBounds(rate: number) {
  return getPricingBoundsResult(rate).rate;
}

function createPricingBoundsDecision(rate: number): PricingDecisionStep | null {
  const boundsResult = getPricingBoundsResult(rate);

  if (!boundsResult.rule || boundsResult.rate === toMoney(rate)) {
    return null;
  }

  return createPricingDecisionStep({
    rule: boundsResult.rule,
    label: boundsResult.label ?? "Pricing Guardrail",
    previousRate: rate,
    newRate: boundsResult.rate,
    adjustmentPercent: null,
  });
}

function applyNightlyRateRounding(rate: number) {
  return Math.round(toMoney(rate));
}

function createNightlyRateRoundingDecision(
  rate: number
): DecisionStep<number> | null {
  const roundedRate = applyNightlyRateRounding(rate);

  if (roundedRate === toMoney(rate)) {
    return null;
  }

  return createPricingDecisionStep({
    rule: "NIGHTLY_RATE_ROUNDING",
    label: "Nightly Rate Rounding",
    previousRate: rate,
    newRate: roundedRate,
    adjustmentPercent: null,
  });
}

const stayDates = buildStayDates(nightRangeStart, nights);

const nightlyRateByDate = new Map(
  property.nightlyRates.map((item) => [
    toDateKey(item.date),
    {
      rate: toMoney(item.rate),
      reason: item.reason ?? "CUSTOM_RATE",
    },
  ])
);

const nightlyRates = stayDates.map((date) => {
  const dateKey = toDateKey(date);
  const override = nightlyRateByDate.get(dateKey);
  const baseRateForDate = override?.rate ?? fallbackNightlyRate;

   const pricingBreakdown: PricingDecisionStep[] = [
    createPricingDecisionStep({
      rule: override ? "CUSTOM_RATE" : "BASE_RATE",
      label: override ? "Manual Override" : "Base Rate",
      previousRate: baseRateForDate,
      newRate: baseRateForDate,
      adjustmentPercent: null,
    }),
  ];

    const occupancy = override ? null : occupancyForNight(date);
    if (enrolled && occupancyEnabled && !override && pricingBreakdown[0]) {
      pricingBreakdown[0].metadata = { ...pricingBreakdown[0].metadata, monthlyOccupancy: true };
    }
    if (input.includeOccupancyDetails && occupancy && pricingBreakdown[0]) {
      pricingBreakdown[0].metadata = { ...pricingBreakdown[0].metadata, occupancy };
    }

    let currentRate = baseRateForDate;

  if (!override) {
    const seasonalDecision = createSeasonalDecision(currentRate, date);

    if (seasonalDecision) {
      pricingBreakdown.push(seasonalDecision);
      currentRate = seasonalDecision.newValue;
    }

    const holidayDecision = createHolidayDecision(currentRate, date);

    if (holidayDecision) {
      pricingBreakdown.push(holidayDecision);
      currentRate = holidayDecision.newValue;
    }

    const occupancyDecision = createOccupancyDecision(currentRate, enrolled ? (occupancy?.inWindow ? occupancy.percent : null) : previousPercent);

    if (occupancyDecision) {
      pricingBreakdown.push(occupancyDecision);
      currentRate = occupancyDecision.newValue;
    }

    const leadTimeDecision = createLeadTimeDecision(currentRate, date);

    if (leadTimeDecision) {
      pricingBreakdown.push(leadTimeDecision);
      currentRate = leadTimeDecision.newValue;
    }

    const weekendDecision = createWeekendDecision(currentRate, date);

    if (weekendDecision) {
      pricingBreakdown.push(weekendDecision);
      currentRate = weekendDecision.newValue;
    }
  }

  const finalRateBeforeBounds = currentRate;

  const pricingBoundsDecision = createPricingBoundsDecision(finalRateBeforeBounds);

  if (pricingBoundsDecision) {
    pricingBreakdown.push(pricingBoundsDecision);
    currentRate = pricingBoundsDecision.newValue;
  } else {
    currentRate = applyPricingBounds(currentRate);
  }

  const boundedRate = currentRate;

  const roundingDecision = createNightlyRateRoundingDecision(boundedRate);

  if (roundingDecision) {
    pricingBreakdown.push(roundingDecision);
    currentRate = roundingDecision.newValue;
  } else {
    currentRate = applyNightlyRateRounding(currentRate);
  }

  const finalRate = currentRate;

  pricingBreakdown.push(
    createPricingDecisionStep({
      rule: "FINAL_RATE",
      label: "Final Rate",
      previousRate: baseRateForDate,
      newRate: finalRate,
      adjustmentPercent: null,
    })
  );
 
  const appliedRules = [
    ...(override ? [override.reason ?? "CUSTOM_RATE"] : []),
    ...pricingBreakdown
      .filter(
        (step) =>
          step.status === "APPLIED" &&
          step.rule !== "CUSTOM_RATE" &&
          step.rule !== "BASE_RATE" &&
          step.rule !== "FINAL_RATE" &&
          step.rule !== "NIGHTLY_RATE_ROUNDING"
      )
      .map((step) => step.rule),
  ];

  const normalizedAppliedRules =
    appliedRules.length > 0 ? Array.from(new Set(appliedRules)) : ["BASE_RATE"];

  return {
    date: dateKey,
    rate: finalRate,
    reason: normalizedAppliedRules[0],
    appliedRules: normalizedAppliedRules,
    pricingBreakdown,
  };
}); 

const nightlyRate = fallbackNightlyRate;
const cleaningFee = toMoney(property.cleaningFee);
const nightlySubtotal = toMoney(
  nightlyRates.reduce((sum, item) => sum + item.rate, 0)
);

const auditEntries = input.includeAuditEntries === false
  ? []
  : nightlyRates.map((item) =>
  createRevenueAuditEntry({
    entityId: input.propertyId,
    decisionId: `revenue-pricing:${input.propertyId}:${item.date}`,
    pricingBreakdown: item.pricingBreakdown,
    reason: item.reason,
    metadata: {
      propertyId: input.propertyId,
      date: item.date,
      rate: item.rate,
      appliedRules: item.appliedRules,
      currency: "usd",
    },
  })
);
const amenityItems = property.amenities.map((amenity) => {
    const baseAmount = toMoney(amenity.amount);

    const computedAmount =
      amenity.feeType === "PER_NIGHT"
        ? toMoney(baseAmount * nights)
        : baseAmount;

    const isSelected =
      amenity.chargeMode === "REQUIRED" ||
      (amenity.chargeMode === "OPTIONAL" && selectedAmenityIds.has(amenity.id));

    const amount = isSelected ? computedAmount : 0;

    return {
      id: amenity.id,
      name: amenity.name,
      description: amenity.description,
      chargeMode: amenity.chargeMode,
      feeType: amenity.feeType,
      amount,
      baseAmount,
      isSelected,
    };
  });

  const chargedAmenityItems = amenityItems.filter((item) => item.amount > 0);

  const amenitiesTotal = toMoney(
    chargedAmenityItems.reduce((sum, item) => sum + item.amount, 0)
  );

  const taxableSubtotal = toMoney(
    nightlySubtotal + cleaningFee + amenitiesTotal
  );

  const taxItems = property.taxes.map((tax) => {
    const percentage = toMoney(tax.percentage);
    const amount = toMoney(taxableSubtotal * (percentage / 100));

    return {
      id: tax.id,
      name: tax.name,
      percentage,
      amount,
    };
  });

  const taxesTotal = toMoney(
    taxItems.reduce((sum, item) => sum + item.amount, 0)
  );

  const totalAmount = toMoney(taxableSubtotal + taxesTotal);

return {
  currency: "usd",
  nights,
  nightlyRate,
  nightlyRates,
  nightlySubtotal,
  cleaningFee,
  amenities: amenityItems,
  chargedAmenities: chargedAmenityItems,
  amenitiesTotal,
  taxableSubtotal,
  taxes: taxItems,
  taxesTotal,
  totalAmount,
  totalAmountCents: Math.round(totalAmount * 100),
  auditEntries,
};
}

function toDateKey(date: Date) {
  return date.toISOString().slice(0, 10);
}

function addDays(date: Date, days: number) {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function startOfUtcDay(date: Date) {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  );
}

function buildStayDates(checkIn: Date, nights: number) {
  return Array.from({ length: nights }, (_, index) =>
    startOfUtcDay(addDays(checkIn, index))
  );
}
