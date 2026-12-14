-- Gmail linking is authority. Preserve connections and all conversation storage.
ALTER TABLE "user" DROP COLUMN "gmailAgentEnabled", DROP COLUMN "gmailAgentOptOut", DROP COLUMN "gmailAgentRevision";
