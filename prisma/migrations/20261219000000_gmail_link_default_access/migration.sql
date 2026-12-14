ALTER TABLE "user" ADD COLUMN "gmailAgentOptOut" BOOLEAN NOT NULL DEFAULT false;

-- Legacy rows have no toggle audit. Preserve disabled users rather than silently undoing an opt-out.
UPDATE "user" SET "gmailAgentOptOut" = true WHERE "gmailAgentEnabled" = false;
