declare module "@friggframework/core" {
  import type { SendMessageCommandInput } from "@aws-sdk/client-sqs";
  import type { RateLimitHint } from "@friggframework/errors";
  import type {
    RateLimitPolicy,
    RateLimitSignal,
  } from "@friggframework/module-plugin";

  export { RateLimitError } from "@friggframework/errors";

  export class Delegate implements IFriggDelegate {
    delegate: any;
    delegateTypes: any[];

    constructor(params: Record<string, unknown> & { delegate?: unknown });
    notify(delegateString: string, object?: any): Promise<any>;
    receiveNotification(
      notifier: any,
      delegateString: string,
      object?: any
    ): Promise<any>;
  }

  interface IFriggDelegate {
    delegate: any;
    delegateTypes: any[];

    notify(delegateString: string, object?: any): Promise<any>;
    receiveNotification(
      notifier: any,
      delegateString: string,
      object?: any
    ): Promise<any>;
  }

  export interface BatchItemFailure {
    itemIdentifier: string;
  }

  export interface BatchItemFailuresResponse {
    batchItemFailures: BatchItemFailure[];
  }

  export class Worker implements IWorker {
    getQueueURL(params: GetQueueURLParams): Promise<string | undefined>;

    run(params: { Records: any }, context?: object): Promise<BatchItemFailuresResponse>;

    send(params: object & { QueueUrl: any }, delay?: number): Promise<string>;

    sendAsyncSQSMessage(params: SendSQSMessageParams): Promise<string>;

    recordRateLimitWait(
      body: object,
      error: Error,
      state: RateLimitWaitState
    ): Promise<void>;

    clearRateLimitWait(
      body: object,
      options?: { deferralId?: string }
    ): Promise<void>;

    decideRateLimited(
      event: RateLimitedEvent
    ): Promise<RateLimitedDecision | void>;

    /** Runs past the delay tier, for an unknown retryAt, or at a cap. */
    recordRateLimitMessage(
      body: object,
      error: Error,
      limit: { retryAt: Date; capped: boolean }
    ): Promise<void>;
  }

  /** ADR-049 section 3. The input of the RATE_LIMITED event handler. */
  export type RateLimitedEvent = {
    retryAt?: Date;
    waitMs?: number;
    reason?: string;
    module?: string;
    scopeKey?: string;
    message: object;
    delivery: {
      messageId: string;
      receiveCount?: number;
      deferrals: number;
      deferredMs: number;
      /** Deferrals by the pacer (no call sent); they do not count in `deferrals`. */
      pacedDeferrals: number;
    };
  };

  /** `defer` or no value runs the default handler. A throw counts as `retry`. */
  export type RateLimitedDecision = "defer" | "drop" | "retry";

  export type RateLimitWaitState = {
    status: "WAITING" | "EXHAUSTED";
    mechanism: "delay" | "schedule" | "visibility" | "none";
    deferrals: number;
    deferralId?: string;
    retryAt: Date;
  };

  interface IWorker {
    getQueueURL(params: GetQueueURLParams): Promise<string | undefined>;
    run(params: { Records: any }, context?: object): Promise<BatchItemFailuresResponse>;
    send(params: object & { QueueUrl: any }, delay?: number): Promise<string>;
    sendAsyncSQSMessage(params: SendSQSMessageParams): Promise<string>;
  }

  export function loadInstalledModules(): any[];

  export function runWithInvocationDeadline<T>(
    limits: { deadlineAt?: number; maxInProcessWaitMs?: number },
    fn: () => T
  ): T;

  export function remainingInvocationMs(now?: number): number;

  export function classifyRateLimit(
    policy: RateLimitPolicy | undefined,
    signal: RateLimitSignal,
    options?: { now?: number; onClassifyError?: (error: Error) => void }
  ): RateLimitHint | null;

  export function parseRetryAfter(
    value: string | null | undefined,
    options?: { now?: number }
  ): RateLimitHint | null;

  export function parseResetHeaders(
    headers: object | undefined,
    options?: {
      now?: number;
      resetDeltaUnit?: "s" | "ms";
      /** Lists of the provider's own header names, read first. */
      headerNames?: {
        remaining?: string[];
        reset?: string[];
        resetAfter?: string[];
        window?: string[];
      };
    }
  ): RateLimitHint | null;

  export function parseIetfRateLimit(
    headers: object | undefined,
    options?: { now?: number }
  ): RateLimitHint | null;

  /** Where a scope key keeps its shared rate-limit state. */
  export type RateLimitLocation = { scopeKey: string };

  /**
   * A shared rate-limit store (the RateLimitState table by default). A
   * method that returns `null` means the store does not keep that state.
   */
  export interface RateLimitStateStore {
    read(
      location: RateLimitLocation
    ): Promise<{ blockedUntil: Date | null }>;
    block(location: RateLimitLocation, until: Date): Promise<void>;
    reserveSlot(
      location: RateLimitLocation,
      options: { notBefore: Date; notAfter?: Date; intervalMs: number }
    ): Promise<Date | symbol | null>;
    reserveCallSlot(
      location: RateLimitLocation,
      options: {
        nowMs: number;
        intervalMs: number;
        toleranceMs?: number;
        horizonMs: number;
      }
    ): Promise<
      { slotMs: number } | { full: true; nextAtMs: number } | null
    >;
  }

  /** What `reserveSlot` returns when no retry slot fits before `notAfter`. */
  export const RATE_LIMIT_SLOTS_FULL: unique symbol;

  /**
   * The store port. Extend it to keep the shared state in another store
   * (Redis, DynamoDB); each method must be atomic. Unimplemented methods throw.
   */
  export class RateLimitStateRepositoryInterface implements RateLimitStateStore {
    read(
      location: RateLimitLocation
    ): Promise<{ blockedUntil: Date | null }>;
    block(location: RateLimitLocation, until: Date): Promise<void>;
    reserveSlot(
      location: RateLimitLocation,
      options: { notBefore: Date; notAfter?: Date; intervalMs: number }
    ): Promise<Date | symbol | null>;
    reserveCallSlot(
      location: RateLimitLocation,
      options: {
        nowMs: number;
        intervalMs: number;
        toleranceMs?: number;
        horizonMs: number;
      }
    ): Promise<
      { slotMs: number } | { full: true; nextAtMs: number } | null
    >;
  }

  /** The in-process store: the reference behavior, and a store for tests. */
  export class RateLimitStateRepositoryMemory extends RateLimitStateRepositoryInterface {
    constructor(options?: { maxKeys?: number });
  }

  export type RateLimitPacerOptions = {
    localStore?: RateLimitStateStore;
    /** The shared store, or a factory that makes it on first use. */
    sharedStore?:
      | RateLimitStateStore
      | (() => RateLimitStateStore | undefined | null);
    now?: () => number;
    random?: () => number;
    logger?: { warn(message: string, ...args: unknown[]): void };
    telemetry?: {
      count?(
        name: string,
        value: number,
        attributes?: Record<string, string>
      ): void;
    };
    env?: Record<string, string | undefined>;
  };

  export type RateLimitAcquireResult = {
    granted: boolean;
    waitMs: number;
    reason?: 'blocked' | 'window' | 'slot';
    shared?: boolean;
    degraded?: boolean;
  };

  /** Paces the calls of each scope key in this process (one per process). */
  export class RateLimitPacer {
    constructor(options?: RateLimitPacerOptions);
    now: () => number;
    acquire(params: {
      scopeKey: string;
      policy?: RateLimitPolicy;
      budgetMs?: number;
    }): Promise<RateLimitAcquireResult>;
    observe(params: {
      scopeKey: string;
      policy?: RateLimitPolicy;
      headers: NonNullable<RateLimitSignal['headers']>;
      status?: number;
      /** When the request was sent (epoch ms). */
      sentAt?: number;
    }): Promise<void>;
    block(params: {
      scopeKey: string;
      policy?: RateLimitPolicy;
      until: Date;
    }): Promise<void>;
    localBlockedUntil(scopeKey: string): number;
    intervalMs(params: {
      scopeKey: string;
      policy?: RateLimitPolicy;
    }): number | undefined;
    reserveRetry(params: {
      scopeKey: string;
      policy?: RateLimitPolicy;
      notBefore: Date;
      waitMs?: number;
    }): Promise<Date>;
  }

  export function getRateLimitPacer(): RateLimitPacer;

  export function setRateLimitPacer(pacer: RateLimitPacer | undefined): void;

  /**
   * The scope id as it goes into a scope key: an HMAC-SHA-256 with the app
   * secret (FRIGG_RATE_LIMIT_SCOPE_SECRET, else AES_KEY), 32 hex characters.
   * Undefined for an empty value.
   */
  export function hashRateLimitScope(
    value: unknown,
    options?: { secret?: string; env?: Record<string, string | undefined> }
  ): string | undefined;

  type GetQueueURLParams = {
    QueueName: string;
    QueueOwnerAWSAccountId?: string;
  };

  type SendSQSMessageParams = SendMessageCommandInput;
}
