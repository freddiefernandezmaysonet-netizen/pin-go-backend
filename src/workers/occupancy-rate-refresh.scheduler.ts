export const OCCUPANCY_REFRESH_INTERVAL_MS = 60_000;
export function occupancyRefreshWorkerEnabled(env: Record<string,string|undefined> = process.env) {
  return env.OCCUPANCY_RATE_WORKER_ENABLED === "true";
}

type SchedulerDependencies = {
  discover: () => Promise<string[]>;
  refresh: (propertyId: string) => Promise<string>;
  log: (message: string, context?: Record<string, unknown>) => void;
  error: (message: string, context?: Record<string, unknown>) => void;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
};

// Maintain the cadence and the same per-property producer. No Channex
// transport, credentials, locks, device execution, or reservation scheduling here.
export function createOccupancyRefreshScheduler(deps: SchedulerDependencies) {
  let stopped = false;
  let started = false;
  let inFlight: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const schedule = deps.setIntervalFn ?? setInterval;
  const clear = deps.clearIntervalFn ?? clearInterval;

  function runOnce(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (inFlight) return inFlight;
    const work = Promise.resolve().then(async () => {
      try {
        for (const propertyId of await deps.discover()) {
          if (stopped) break;
          try {
            const outcome = await deps.refresh(propertyId);
            if (outcome === "queued") deps.log("occupancy rates queued", { propertyId });
          } catch (error) {
            deps.error("occupancy rate refresh failed", { propertyId, type: (error as Error)?.name });
          }
        }
      } catch {
        deps.error("occupancy rate discovery failed");
      }
    });
    inFlight = work;
    void work.finally(() => { if (inFlight === work) inFlight = null; });
    return work;
  }

  function start() {
    if (started || stopped) return;
    started = true;
    void runOnce();
    timer = schedule(() => { void runOnce(); }, OCCUPANCY_REFRESH_INTERVAL_MS);
  }

  async function stop() {
    stopped = true;
    if (timer !== null) clear(timer);
    timer = null;
    await inFlight;
  }

  return { start, stop, runOnce };
}
