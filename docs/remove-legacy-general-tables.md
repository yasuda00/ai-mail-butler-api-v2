# Remove the unused legacy `general_*` tables

This cleanup removes four Prisma tables that the current app no longer reads or writes. It does **not** remove current chat history or preferences in Mastra's separate `mail_butler_mastra` schema. It does not change Better Auth, Gmail linking, or OpenRouter settings.

## 1. Check the deployed database (read-only)

Open the SQL Editor for the intended Supabase project. These queries assume the documented `mail_butler` schema. If the project uses a different schema, confirm it before proceeding. If a table is missing, reconcile the deployed migration history rather than treating the error as zero rows.

```sql
SELECT 'general_conversation' AS table_name, count(*) AS row_count FROM mail_butler.general_conversation
UNION ALL SELECT 'general_branch', count(*) FROM mail_butler.general_branch
UNION ALL SELECT 'general_turn_lease', count(*) FROM mail_butler.general_turn_lease
UNION ALL SELECT 'general_memory_setting', count(*) FROM mail_butler.general_memory_setting;
```

If any count is nonzero, stop and decide whether to retain, export, or intentionally discard those rows. Before deploying, confirm you have a recoverable backup and that no older app instance or job still uses the tables. Recovering dropped data requires a backup or export; creating empty tables again does not recover the rows.

## 2. Review the prepared migration

The Prisma schema no longer declares these four models or their relations. `OpenRouterSetting.revision` remains in place: the old `general_memory` migration also added that active column.

The [forward migration](../prisma/migrations/20261216000000_drop_legacy_general_tables/migration.sql) is ready to apply with `npx prisma migrate deploy`. Do not generate a second migration or paste this SQL into the Supabase SQL Editor. The unqualified names use the schema configured in the Prisma connection URL. The order removes dependent tables first; omitting `CASCADE` makes an unexpected dependency fail the transaction rather than be silently removed.

```sql
BEGIN;
DROP TABLE "general_turn_lease";
DROP TABLE "general_branch";
DROP TABLE "general_conversation";
DROP TABLE "general_memory_setting";
COMMIT;
```

## 3. Verify locally, then deploy

1. Point `DATABASE_URL` at a **disposable PostgreSQL database** with `?schema=mail_butler`. Run `npx prisma migrate deploy`, `npm test`, and `npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script`. Check that the diff contains no `general_*` changes. The pre-existing `gmail_connection` and `open_router_setting` foreign-key drift is separate; don't include it in this cleanup.
2. Also test an upgrade from the previous six migrations on a disposable database. Seed the four legacy tables plus representative active user, Gmail connection, and OpenRouter settings rows. Apply the new migration and verify that only the four legacy tables disappear and the active rows (including the OpenRouter revision) survive.
3. After the row-count/retention and backup checks are complete, point `DATABASE_URL` at the verified Supabase project, using the existing schema and TLS settings. Run `npx prisma migrate deploy`, then `npx prisma migrate status`. Do not use `prisma db push`, `prisma migrate reset`, or a manual drop on the hosted database.
4. In the target SQL Editor, run the post-check below: expect **zero rows**. Then smoke-test sign-in, the OpenRouter settings page, and a normal chat. If you use a different schema, adjust the post-check to match.

```sql
SELECT table_name
FROM information_schema.tables
WHERE table_schema = 'mail_butler'
  AND table_name IN ('general_conversation', 'general_branch', 'general_turn_lease', 'general_memory_setting');
```
