import type {
  HotelBookingTransition,
  HotelChannexMapping,
  HotelInventoryState,
  HotelRatePlan,
} from "../hotel-inventory/model.js";

/** Internal application actor; never an asserted provider identity from a guest. */
export type HotelInventoryActor = Readonly<{ id: string; role?: string; orgId?: string }>;

/** Categories, physical rooms and scope always come from the stored draft. */
export type HotelInventoryPromotionInput = Readonly<{
  requestId: string;
  expectedSetupVersion: number;
  currency: string;
  ratePlans: readonly HotelRatePlan[];
  channexMapping?: HotelChannexMapping;
}>;

export type PersistedHotelInventory = Readonly<{
  sourceSetupVersion: number;
  inventoryRevision: number;
  state: HotelInventoryState;
}>;

export type HotelInventoryPromotionResult = PersistedHotelInventory & Readonly<{ replayed: boolean }>;
export type PersistedHotelBookingTransition = HotelBookingTransition & Readonly<{ inventoryRevision: number }>;

export class HotelInventoryPersistenceError extends Error {
  constructor(readonly status: number, readonly code: string, message = code) {
    super(message);
    this.name = "HotelInventoryPersistenceError";
  }
}
