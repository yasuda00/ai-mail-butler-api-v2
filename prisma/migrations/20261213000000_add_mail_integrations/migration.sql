CREATE TABLE "open_router_setting" (
    "userId" TEXT NOT NULL PRIMARY KEY REFERENCES "user"("id") ON DELETE CASCADE,
    "ciphertext" TEXT NOT NULL,
    "model" TEXT,
    "endpoint" TEXT
);

CREATE TABLE "gmail_connection" (
    "userId" TEXT NOT NULL PRIMARY KEY REFERENCES "user"("id") ON DELETE CASCADE,
    "accountId" TEXT,
    "pendingId" TEXT,
    "pendingState" TEXT,
    "pendingSession" TEXT,
    "pendingExpiresAt" TIMESTAMP(3),
    "revoking" BOOLEAN NOT NULL DEFAULT false
);

CREATE UNIQUE INDEX "gmail_connection_accountId_key" ON "gmail_connection"("accountId");
