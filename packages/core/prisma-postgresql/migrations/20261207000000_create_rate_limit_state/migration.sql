-- CreateTable
-- Shared rate-limit state, one row per scope key (ADR-049 section 6, pacing
-- 2b). Every worker that calls with the key updates the row, up to once per
-- provider call. The table is narrow and has no secondary index, and
-- fillfactor 50 leaves room in each page, so updates are HOT (no index writes)
-- and vacuum stays cheap. It is apart from "Entity", so a lock or a migration
-- there never stops a paced call. Times are epoch milliseconds.
CREATE TABLE "RateLimitState" (
    "scopeKey" TEXT NOT NULL,
    "blockedUntil" BIGINT,
    "nextSlotMs" BIGINT,
    "nextCallMs" BIGINT,
    "expiresAt" BIGINT NOT NULL,

    CONSTRAINT "RateLimitState_pkey" PRIMARY KEY ("scopeKey")
) WITH (fillfactor = 50);
