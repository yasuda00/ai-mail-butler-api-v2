ALTER TABLE "user"
  ADD COLUMN "gmailAgentEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "gmailAgentRevision" TEXT NOT NULL DEFAULT (gen_random_uuid())::text;
