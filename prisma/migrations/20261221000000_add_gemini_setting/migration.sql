CREATE TABLE "gemini_setting" (
    "userId" TEXT NOT NULL PRIMARY KEY REFERENCES "user"("id") ON DELETE CASCADE,
    "ciphertext" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "revision" TEXT NOT NULL
);
