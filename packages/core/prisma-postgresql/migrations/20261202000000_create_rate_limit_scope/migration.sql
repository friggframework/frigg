-- CreateTable
-- Shared rate-limit state, one row per scope key (ADR-049 section 6). No
-- userId, no foreign key and no secret: a scope key is a module label and a
-- database id.
CREATE TABLE "RateLimitScope" (
    "id" SERIAL NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "blockedUntil" TIMESTAMP(3),
    "slotEpoch" TIMESTAMP(3),
    "slotCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RateLimitScope_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RateLimitScope_scopeKey_key" ON "RateLimitScope"("scopeKey");
