CREATE TABLE "nylas_connection" (
    "userId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    CONSTRAINT "nylas_connection_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "nylas_connection_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "nylas_connection_grantId_key" ON "nylas_connection"("grantId");
