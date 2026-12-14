---
name: "postgres-provisioning-and-migration"
created: "2026-09-30T05:25:55.931Z"
status: pending
---

# Master Plan: Provision PostgreSQL (Snowflake Postgres) + Migrate SQLite Data

## Why this plan exists

You asked for two things:

1. Provision a PostgreSQL instance (Snowflake Postgres) and test connecting DimBuilder to it.
2. Run the automated SQLite → PostgreSQL migration to move existing data.

Both scripts (`scripts/migrate-pg.mjs` and `scripts/sqlite-to-postgres.mjs`) and the whole async `DbClient` abstraction already exist in this codebase from an earlier PostgreSQL-backend project (`docs/superpowers/plans/2026-06-06-postgresql.md`, merged into `main`). Docker Compose, `.env.example`, and a `test:postgres` suite are already wired up.

**However**, while investigating I found two real schema-parity bugs introduced *after* that original Postgres work landed, when this session's dimension-approval-status feature (and, earlier, project versioning) were added to SQLite without a matching Postgres change. If we provision Postgres and migrate data today without fixing these, the app will boot but silently break (missing table = hard SQL error the first time a version-related query runs; missing bootstrap call = brand-new columns simply never get created).

So this plan fixes the two bugs first (Tasks 1–4), *then* does the two things you actually asked for (Tasks 5–8).

## Gap #1 — `project_versions` table doesn't exist in Postgres at all

SQLite's schema (`src/server/db/schema.ts`) defines:

```
projects.version_number / version_label / seeded_at   (added via evolveSchema() in database.ts)
project_versions table                                 (id, project_id, version_number, version_label,
                                                          source_file_name, seeded_at, created_by,
                                                          summary_json, snapshot_json, description)
+ unique index ux_project_versions_project_version
```

`src/server/db/schema/postgres.sql` has **none of this** — no `project_versions` table, no version columns on `projects`. These were added directly in `database.ts`'s `evolveSchema()` function (a SQLite-only, hand-rolled `ALTER TABLE` pass), which has zero Postgres counterpart — not even a migration file. Project Versioning (the v1/v2/v3 feature) will hard-fail on Postgres today.

**Fix:** add the table/columns/index straight into `schema/postgres.sql` (safe — this is a brand-new instance, no existing Postgres rows to reconcile).

## Gap #2 — the app never bootstraps/migrates Postgres on its own

- `createSqliteClient()` (`src/server/db/sqliteClient.ts`) calls `bootstrapSqliteSchema(db)` automatically, which applies the baseline schema **and** runs every pending migration (`runMigrationsSync`) on every app start.
- `createPostgresClient()` (`src/server/db/postgresClient.ts`) does **not** call `bootstrapPostgresSchema()`. It just opens a connection pool. `src/server/index.ts` calls `createDbClient()` → `createPostgresClient()` directly with no bootstrap step.
- The standalone CLI `scripts/migrate-pg.mjs` only applies `schema/postgres.sql` + `.sql` files in `migrations/postgres/` (currently `001`–`008`). It never calls the shared `runMigrations()` from `migrations.ts`, so migrations `009`–`012` (encrypted secrets, Azure AD fields, change-set edit proposals, **entity approval\_status** — the column this session's dimension-review-highlight feature depends on) would silently never get applied if you only ever run this CLI.
- I confirmed `ensureColumn()` (used inside migrations 002–012's `up()` functions) **is** dialect-aware — it branches on `client.dialect` and uses `information_schema.columns` for Postgres, so once `runMigrations()` actually executes against a Postgres client, all 12 migrations apply cleanly and won't double-apply against the `.sql`-file mechanism (both paths share the same migration `id` string as the `schema_migrations` primary key).

**Fix:** call `bootstrapPostgresSchema(client)` right after creating the Postgres pool in `createDbClient.ts`/`postgresClient.ts`, mirroring what SQLite already does. This makes Postgres self-healing on every boot — new migrations just work automatically, and `migrate-pg.mjs` becomes an optional manual pre-flight/diagnostic tool rather than a hard requirement.

## Task-by-task

### Task 1 — Fix `schema/postgres.sql`

Add, near the existing `projects` / after `varying_property_values` block:

- `projects`: `version_number INTEGER NOT NULL DEFAULT 1`, `version_label TEXT NOT NULL DEFAULT 'v1'`, `seeded_at TEXT NOT NULL DEFAULT ''`
- New `project_versions` table (mirrors `schema.ts` exactly: id, project\_id FK, version\_number, version\_label, source\_file\_name, seeded\_at, created\_by, summary\_json, snapshot\_json, description)
- `CREATE UNIQUE INDEX IF NOT EXISTS ux_project_versions_project_version ON project_versions(project_id, version_number);`

### Task 2 — Auto-bootstrap Postgres on client creation

Modify `createPostgresClient()` in `postgresClient.ts` (or wrap it in `createDbClient.ts`) to call `await bootstrapPostgresSchema(client)` before returning the client. Verify no circular import issues (`bootstrapPostgresSchema.ts` imports from `./migrations`, `./dbClient`, `./sql`, `./seedPropertyDefaultCatalog` — none import `postgresClient.ts`, so this is safe).

### Task 3 — Regression test

Add assertions (new test or extend `postgresSchema.test.ts`) that after `bootstrapPostgresSchema(client)`:

- `project_versions` exists in `pg_tables`
- `projects` has `version_number`, `version_label`, `seeded_at` columns (query `information_schema.columns`)
- `dimension_members` has `approval_status`; `dimension_relationships` has `approval_status` and `original_parent_key`

Run via `npm run test:postgres` with `PG_TEST_URL` pointed at the Task 5 Docker Postgres.

### Task 4 — Convenience scripts (optional polish)

Add to `package.json`:

```
"migrate:pg": "node scripts/migrate-pg.mjs",
"migrate:sqlite-to-pg": "node scripts/sqlite-to-postgres.mjs"
```

### Task 5 — Verify against local Docker Postgres first

1. `docker compose up -d postgres` (uses existing `docker-compose.yml`, host port `5433`)

2. Set `DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/dimbuilder` and `PG_TEST_URL` to the same value in your shell/`.env`

3. Run `npm run test:postgres` — expect all suites green, including the new Task 3 assertions

4. Start the app with that `DATABASE_URL` set (`npm run dev:api`) and confirm:

   - Clean boot, no errors in logs
   - `GET /api/health` returns 200
   - Create a project through the UI, seed a version, confirm no SQL errors

5. `node scripts/smoke-test.mjs` with `DATABASE_URL` set for an HTTP-level end-to-end check

This isolates "did we fix the code" from "is the real Snowflake Postgres instance reachable" — cheaper and faster to iterate against local Docker.

### Task 6 — Provision Snowflake Postgres and point DimBuilder at it

1. In Snowsight, create a Snowflake Postgres instance (this is a GA Snowflake product — a dedicated, fully-managed Postgres server, 100% wire-compatible with standard `pg` drivers, no code changes needed beyond a normal connection string).
2. Copy the libpq connection string Snowsight gives you (format: `postgresql://<user>:<password>@<host>:<port>/<database>?sslmode=require`).
3. Set `DATABASE_URL` to that string in `.env` (and `DATABASE_POOL_MAX` if you want to tune pool size).
4. Repeat the same verification as Task 5, step 4–5, but now against the real instance.
5. Watch for SSL: `pg-connection-string@2.13` (already installed) parses `sslmode=require` out of the URL automatically into the `ssl` option for `pg.Pool` — should just work. If the connection fails with an SSL/cert error, the fallback is an explicit `ssl: { rejectUnauthorized: false }` (or a proper CA bundle) passed into `new Pool({...})` in `postgresClient.ts`.
6. Run `npm run test:postgres` with `PG_TEST_URL` set to the Snowflake Postgres string — this is the strongest proof the schema and every repository method work against the real target, not just Docker.

### Task 7 — Run the SQLite → Postgres data migration

1. Stop the local app (avoid copying mid-write).
2. Clear whatever test project(s) got created in Task 6's verification: `node scripts/sqlite-to-postgres.mjs --sqlite data/app.db --postgres "$DATABASE_URL" --truncate` (the `--truncate` flag wipes destination tables in FK-safe reverse order before copying, so you get a clean 1:1 copy of your real SQLite data rather than a mix of test + real rows).
3. Read the printed verification table (`Table | Source | Dest | Match`) — every row must say `OK`. Any `MISMATCH` stops the process (script exits non-zero) — investigate before proceeding.

### Task 8 — Spot-check + keep a rollback path

1. Point the running app at the Postgres `DATABASE_URL` and log in.
2. Open a real migrated project: confirm dimensions/members/relationships load, version history (v1/v2/v3) shows correctly, and any pending/orange-highlighted approval items still render (this exercises the exact `approval_status` column this session added).
3. Do **not** delete `data/app.db` — keep it as the rollback point until the Postgres-backed deployment has been used in production for a confidence period. Rolling back just means unsetting `DATABASE_URL` and restarting.

## What you don't need to worry about

- No repository/route code changes are needed — `repositories.ts` already talks to Postgres through the dialect-agnostic `DbClient` (confirmed working via the existing `test:postgres` suite, 767 SQLite + 12+ Postgres tests passing per the original migration plan's changelog).
- No Azure Blob / Azure AD credentials needed for this phase — that's a separate, later phase (OneStream↔Snowflake Stage transport), not part of provisioning the database.
