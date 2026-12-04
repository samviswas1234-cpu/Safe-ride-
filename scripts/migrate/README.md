# Supabase to Convex + Clerk data migration

Run from the repo root. Needs Deno and (for the Convex steps) `npm install` run at the repo root.

## Env vars
- `CLERK_SECRET_KEY`: Clerk secret key of the instance users are imported into (`import-convex.ts`).
- `SUPABASE_DB_URL`: Supabase Postgres connection string (`export-supabase.ts`).
- Convex target: the CLI uses `.env.local` at the repo root (dev) or `--prod` (needs `CONVEX_DEPLOY_KEY` or a logged-in CLI).

Set them in the shell only; nothing writes them to disk.

## Order
1. Users (Clerk CLI, keeps bcrypt passwords):
   `clerk migrate export supabase`, then `clerk migrate import <file> --source supabase --dry-run`,
   check that `external_id` is the Supabase user id, then the same without `--dry-run`.
   Only users with a confirmed email and a password move; the others are listed in step 2.
2. `deno run --allow-net --allow-env --allow-read --allow-write scripts/migrate/export-supabase.ts`
   (read-only; writes `.saferide/migration/supabase-export.json`, prints counts and users that will not move).
3. `deno run --allow-net --allow-env --allow-read --allow-write --allow-run scripts/migrate/import-convex.ts --dry-run`
   (maps owners to Clerk ids, writes `staging.jsonl`, sends nothing). Add `--allow-unowned` if it lists unmapped owners and you accept those devices importing without an owner.
4. Same command without `--dry-run` (add `--prod` for production). It loads the staging table, runs
   `migrations:apply`, waits for the counts and compares them with the export; exit code 1 on mismatch.
   Use a fresh deployment: counts are table totals.
5. `npx convex run migrations:clearStaging` from the repo root (add `--prod`).

## Cleanup
Delete `.saferide/migration/` (location data) and `.clerk/migrate/` (password hashes). Both are git-ignored.

## Tests
`deno test scripts/migrate` covers the pure transformation (`transform.ts`).
