-- CreateTable
-- Shared rate-limit state, one row per scope key (ADR-049 section 6). No
-- userId, no foreign key and no secret: a scope key is a module label and a
-- database id, or a hash. The key is the primary key, so each write is one
-- INSERT ... ON CONFLICT statement.
CREATE TABLE "RateLimitScope" (
    "scopeKey" TEXT NOT NULL,
    "blockedUntil" TIMESTAMP(3),
    "nextSlotMs" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RateLimitScope_pkey" PRIMARY KEY ("scopeKey")
);
