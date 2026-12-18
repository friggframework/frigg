/// <reference path="../index.d.ts" />
import {
  RateLimitError,
  RateLimitPacer,
  RateLimitStateRepositoryInterface,
  RateLimitStateRepositoryMemory,
  RATE_LIMIT_SLOTS_FULL,
  getRateLimitPacer,
  hashRateLimitScope,
  parseResetHeaders,
  setRateLimitPacer,
} from "@friggframework/core";
import type {
  RateLimitLocation,
  RateLimitStateStore,
} from "@friggframework/core";
import type { RateLimitPolicy } from "@friggframework/module-plugin";

const error = new RateLimitError({ waitMs: 1_000 });
const isRateLimited: true = error.isRateLimited;
const retryAt: Date | undefined = error.retryAt;

const policy: RateLimitPolicy = { resetDeltaUnit: "ms" };
const hint = parseResetHeaders({}, { now: 0, resetDeltaUnit: "ms" });

class FullStore extends RateLimitStateRepositoryInterface {
  async reserveSlot(_location: RateLimitLocation) {
    return RATE_LIMIT_SLOTS_FULL;
  }
}
const sharedStore: RateLimitStateStore = new RateLimitStateRepositoryMemory();
const fullStore: RateLimitStateStore = new FullStore();

const pacer = new RateLimitPacer({ now: () => 0, env: {}, sharedStore });
setRateLimitPacer(pacer);
const scopeId: string | undefined = hashRateLimitScope("api-key", {
  secret: "app-secret",
});
async function pace(): Promise<number> {
  const scopeKey = `acme:custom:${scopeId}`;
  const gate = await getRateLimitPacer().acquire({
    scopeKey,
    policy: { shared: true },
    budgetMs: 1_000,
  });
  await pacer.observe({
    scopeKey,
    headers: new Map([["x-ratelimit-remaining", "3"]]),
    status: 200,
    sentAt: pacer.now(),
  });
  const retryAt: Date = await pacer.reserveRetry({
    scopeKey,
    notBefore: new Date(0),
  });
  return gate.granted ? gate.waitMs : retryAt.getTime();
}

export { isRateLimited, retryAt, policy, hint, pace, fullStore };
