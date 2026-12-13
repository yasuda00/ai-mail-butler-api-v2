ALTER TABLE "open_router_setting" ADD COLUMN "revision" TEXT NOT NULL DEFAULT (gen_random_uuid())::text;

CREATE TABLE "general_conversation" (
    "id" UUID PRIMARY KEY,
    "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "title" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3)
);
CREATE INDEX "general_conversation_userId_createdAt_idx" ON "general_conversation"("userId", "createdAt");

CREATE TABLE "general_branch" (
    "id" UUID PRIMARY KEY,
    "conversationId" UUID NOT NULL REFERENCES "general_conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "parentId" UUID,
    "throughId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "general_branch_conversationId_createdAt_idx" ON "general_branch"("conversationId", "createdAt");

CREATE TABLE "general_memory_setting" (
    "userId" TEXT PRIMARY KEY REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "revision" TEXT NOT NULL,
    "recall" BOOLEAN NOT NULL DEFAULT false,
    "embedding" JSONB
);
