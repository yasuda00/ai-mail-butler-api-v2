CREATE TABLE "general_turn_lease" (
    "branchId" UUID PRIMARY KEY REFERENCES "general_branch"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "submission" TEXT NOT NULL UNIQUE,
    "token" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL
);
