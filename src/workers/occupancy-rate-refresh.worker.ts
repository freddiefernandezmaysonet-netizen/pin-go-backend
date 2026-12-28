import { createOccupancyRefreshScheduler, occupancyRefreshWorkerEnabled } from "./occupancy-rate-refresh.scheduler";

// Disabled process does not import the database client, read properties or
// produce events. Its only responsibility is to wait for a service restart.
if (!occupancyRefreshWorkerEnabled()) {
  console.log("[occupancy-rate-refresh.worker] disabled; no database or rate work");
  const idle = setInterval(() => {}, 60_000);
  const shutdownDisabled = () => clearInterval(idle);
  process.once("SIGINT", shutdownDisabled);
  process.once("SIGTERM", shutdownDisabled);
} else {
  const { prisma } = await import("../lib/prisma");
  const { occupancyRefreshIds, refreshOccupancyRates } = await import("../services/occupancy-rate-refresh.service");
  const scheduler = createOccupancyRefreshScheduler({
    discover: () => occupancyRefreshIds(prisma),
    refresh: propertyId => refreshOccupancyRates(prisma, propertyId),
    log: (message, context) => console.log("[occupancy-rate-refresh.worker]", message, context ?? {}),
    error: (message, context) => console.error("[occupancy-rate-refresh.worker]", message, context ?? {}),
  });
  let closing = false;
  async function shutdown(signal: string) {
    if (closing) return;
    closing = true;
    try {
      await scheduler.stop();
      await prisma.$disconnect();
      console.log("[occupancy-rate-refresh.worker] stopped", signal);
    } catch {
      console.error("[occupancy-rate-refresh.worker] shutdown failed");
      process.exitCode = 1;
    }
  }
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  console.log("[occupancy-rate-refresh.worker] starting; rate producer only");
  scheduler.start();
}
