BEGIN;

ALTER TABLE "gmail_connection"
    ADD COLUMN "id" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
    DROP CONSTRAINT "gmail_connection_pkey",
    ADD CONSTRAINT "gmail_connection_pkey" PRIMARY KEY ("id");

CREATE INDEX "gmail_connection_userId_idx" ON "gmail_connection"("userId");

DELETE FROM "gmail_connection" WHERE "accountId" IS NULL AND "pendingState" IS NULL AND NOT "revoking";

-- Serialize link attempts for a user without limiting their linked mailboxes.
CREATE UNIQUE INDEX "gmail_connection_one_pending_per_user"
    ON "gmail_connection"("userId") WHERE "accountId" IS NULL;

COMMIT;
