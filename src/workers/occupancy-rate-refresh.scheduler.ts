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
  let completedCycles = 0;
  let inFlight: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  const schedule = deps.setIntervalFn ?? setInterval;
  const clear = deps.clearIntervalFn ?? clearInterval;

  function runOnce(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (inFlight) return inFlight;
    const work = Promise.resolve().then(async () => {
      try {
        const properties = await deps.discover();
        const counts = { discovered: properties.length, checked: 0, queued: 0, unchanged: 0, disabled: 0, no_channel: 0, busy: 0, failed: 0, other: 0 };
        for (const propertyId of properties) {
          if (stopped) break;
          counts.checked++;
          try {
            const outcome = await deps.refresh(propertyId);
            if (outcome === "queued") {
              counts.queued++;
              deps.log("occupancy rates queued", { propertyId });
            } else if (outcome === "unchanged" || outcome === "disabled" || outcome === "no_channel" || outcome === "busy") {
              counts[outcome]++;
            } else {
              counts.other++;
            }
          } catch (error) {
            counts.failed++;
            deps.error("occupancy rate refresh failed", { propertyId, type: (error as Error)?.name });
          }
        }
        // Aggregate diagnostics, no guest/booking identifiers or prices. Log
        // the first two successful discovery cycles and then hourly, so an
        // unchanged-rate cycle can prove the producer is running.
        if (!stopped && counts.checked === counts.discovered) {
          completedCycles++;
          if (completedCycles <= 2 || completedCycles % 60 === 0) {
            deps.log("occupancy cycle completed " + JSON.stringify({ cycle: completedCycles, ...counts }));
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
