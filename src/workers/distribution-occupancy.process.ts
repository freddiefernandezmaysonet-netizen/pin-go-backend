import "dotenv/config";
import type { PrismaClient } from "@prisma/client";
import { prisma } from "../lib/prisma";
import {
  isChannexAriDispatchProcessEntrypoint,
  startChannexAriDispatchProcess,
  type StartChannexAriDispatchProcessInput,
} from "./channex-ari-dispatch.process";

type Rates = Pick<typeof import("../services/occupancy-rate-refresh.service"),
  "occupancyRefreshIds" | "refreshOccupancyRates">;
type Options = Omit<StartChannexAriDispatchProcessInput, "db"> & {
  db: PrismaClient;
  loadRates?: () => Promise<Rates>;
};

// Optional entry point for the existing distribution service. Only the original
// ARI dispatcher can claim deliveries, talk to the provider or handle retries.
export async function startDistributionWithOccupancy(options: Options) {
  const { db, disconnect, loadRates, ...dispatchOptions } = options;
  const logError = (message: string) => {
    if (options.logger) options.logger.error(message);
    else console.error("[distribution.occupancy]", message);
  };
  let closing = false;
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  async function scan() {
    try {
      const rates = await (loadRates ? loadRates() : import("../services/occupancy-rate-refresh.service"));
      if (closing) return;
      const ids = await rates.occupancyRefreshIds(db);
      for (const id of ids) {
        if (closing) break;
        try {
          await rates.refreshOccupancyRates(db, id);
        } catch {
          logError("occupancy property refresh failed");
        }
      }
    } catch {
      logError("occupancy discovery failed");
    }
  }
  function refresh() {
    if (closing) return Promise.resolve();
    if (!pending) pending = scan().finally(() => { pending = undefined; });
    return pending;
  }
  const dispatch = await startChannexAriDispatchProcess({
    ...dispatchOptions, db,
    disconnect: async () => {
      await pending;
      await disconnect();
    },
  });
  if (dispatch.activation.enabled) {
    timer = (options.setIntervalFn ?? setInterval)(() => { void refresh(); }, 60_000);
    void refresh();
  }
  return {
    stop(signal = "MANUAL") {
      if (!stopping) {
        closing = true;
        if (timer) (options.clearIntervalFn ?? clearInterval)(timer);
        stopping = dispatch.stop(signal);
      }
      return stopping;
    },
  };
}

if (isChannexAriDispatchProcessEntrypoint(process.argv[1], import.meta.url)) {
  const running = startDistributionWithOccupancy({ db: prisma, disconnect: () => prisma.$disconnect() });
  const shutdown = async (signal: string) => {
    try {
      await (await running).stop(signal);
    } catch {
      console.error("[distribution.occupancy] shutdown failed");
      process.exitCode = 1;
    }
  };
  process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
  process.once("SIGINT", () => { void shutdown("SIGINT"); });
  void running.catch(async () => {
    console.error("[distribution.occupancy] startup failed");
    process.exitCode = 1;
    await prisma.$disconnect();
  });
}
