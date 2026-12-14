# DimBuilder on Snowflake hybrid tables

Everything lives in the `DIMBUILDER_APP` database. No other database is read or modified.

| Object | Purpose |
|---|---|
| `DIMBUILDER_APP.APP` | Live application tables: 65 hybrid + 14 standard (large-JSON tables) |
| `DIMBUILDER_APP.TEST` | Used and **wiped** by `npm run test:snowflake` |
| `DIMBUILDER_APP.APP.APP_FILES` | Stage mounted at `/app/data` in the container (exports, certification, artifacts, uploads) |
| `DIMBUILDER_APP.APP.IMAGES` | Image repository for the container |
| `DIMBUILDER_APP.APP.SR_OS_METADATABUILDER` | SPCS service (compute pool `EST_APP_COMPUTE_POOL`, warehouse `OPENFLOW_WH`) |

## How the app maps SQLite to Snowflake

- `src/server/db/schema/snowflake.sql` and `snowflakeSchema.json` are **generated** from the real SQLite
  schema: `npm run schema:snowflake`. Regenerate after any schema change in `schema.ts` or migrations.
- Hybrid tables enforce primary keys, unique keys, CHECK constraints and foreign keys on NOT NULL
  columns. Hybrid foreign keys cannot cascade and cannot be NULL, so `ON DELETE CASCADE / SET NULL`
  are performed by `snowflakeClient.ts` (child-first deletes) using `snowflakeSchema.json`.
- A hybrid row is limited to 16 MB, so tables storing whole-project JSON (`project_versions`,
  `project_snapshots`, `project_baselines`, ...) are standard tables with `VARCHAR(128 MB)` columns.
  Bound values over 8 MB are split and concatenated automatically.
- SQLite SQL is translated at runtime (`snowflakeSql.ts`): `ON CONFLICT`/`INSERT OR IGNORE` -> `MERGE`,
  `LIKE` -> `ILIKE` (SQLite LIKE is case-insensitive), backslashes in literals, NULLs sort first.
- Nested transactions join the outer transaction, and repeated single-row inserts inside a
  transaction are sent as one batch.

## 1. One-time setup

Run `deploy/snowflake/01_setup.sql` as `OPENFLOW_ADMIN` (already applied once).

## 2. Local run against Snowflake

1. Create a programmatic access token for your user (Snowsight -> your profile -> Settings ->
   Authentication -> Programmatic access tokens -> Generate). Restrict it to role `OPENFLOW_ADMIN`.
   If your user has no network policy, tick "Bypass requirement for network policy" (or ask an admin
   to attach one). Copy the token once; it is not shown again.
2. Put it in `dimbuilder/.env` as `SNOWFLAKE_TOKEN=...` (the file is git-ignored; never commit it).
3. `npm run dev`. With `DB_DRIVER=snowflake` the API creates any missing tables in
   `DIMBUILDER_APP.APP`, records migrations and seeds defaults on first start.

Switch back to SQLite at any time by setting `DB_DRIVER=sqlite` (or removing it).

## 3. Migrate the SQLite data

```powershell
npm run migrate:sqlite-to-sf -- --sqlite data/app.db
```

- Reads a temporary **copy** of `app.db` (+ WAL), so the source is never modified.
- Loads tables parent-first, one transaction per table; re-runnable (skips tables already matching).
  Use `--truncate` to reload everything.
- Verifies row counts, per-column length/numeric sums, sampled full-row equality (incl. the largest
  rows) and a foreign-key orphan scan; writes `data/migration-report-<timestamp>.md`; exits 1 on any mismatch.
- If the SPCS service's SQLite file is newer than your local `data/app.db`, migrate that file instead.

## 4. Tests

```powershell
npm run test:snowflake   # Snowflake client tests + the existing repository/API suites on DIMBUILDER_APP.TEST
npm test                 # unchanged SQLite suite
```

## 5. Deploy to SPCS

Requires Docker (not currently installed on this machine) or any machine with Docker.

```powershell
# Registry URL: SHOW IMAGE REPOSITORIES IN SCHEMA DIMBUILDER_APP.APP;  (repository_url column)
snow spcs image-registry login -c <connection>        # or: docker login <registry-host> -u <user>
docker build --platform linux/amd64 -t <repository_url>/sr_os_metadatabuilder:hybrid-v1 .
docker push <repository_url>/sr_os_metadatabuilder:hybrid-v1

# Copy existing export files (certifications, artifacts, release packages) into the stage volume:
snow stage copy data/exports @DIMBUILDER_APP.APP.APP_FILES/exports --recursive -c <connection>
```

Then run `deploy/snowflake/02_service.sql`. It creates the service if absent; for later releases use
the commented `ALTER SERVICE ... FROM SPECIFICATION` (never `DROP SERVICE`). In SPCS the container
authenticates with the service's own OAuth token, so no token or secret is stored in the spec.

Rollback: the legacy `DEMO_OPENFLOW.OS_METADATA.SR_OS_METADATABUILDER` service and its SQLite volume
are left untouched and keep working.

## 6. Live OneStream connection (Import from / Export to OneStream)

The service calls the OneStream REST API directly (`/OneStreamApi`, PAT auth). Two Snowflake pieces:

1. Run `deploy/snowflake/03_onestream_egress.sql` as `OPENFLOW_ADMIN` in PEJMPEQ-SPAULDING_US_WEST. It creates
   `DIMBUILDER_APP.APP.ONESTREAM_EGRESS_RULE` (only `partner-spauldingridge.onestreamcloud.com:443`),
   the `ONESTREAM_EAI` integration, the `DIMBUILDER_APP.APP.DIMBUILDER_SECRET_KEY` secret (random value
   generated inside Snowflake), and attaches the integration to the service.
2. Push the new image and apply `service-spec.yaml` (it maps the secret to `DIMBUILDER_SECRET_KEY`) with
   `ALTER SERVICE DIMBUILDER_APP.APP.SR_OS_METADATABUILDER FROM SPECIFICATION $$<service-spec.yaml>$$;`.
   `EXTERNAL_ACCESS_INTEGRATIONS` set in step 1 is kept across spec changes.

To reach another OneStream host, add it to the network rule:
`ALTER NETWORK RULE DIMBUILDER_APP.APP.ONESTREAM_EGRESS_RULE SET VALUE_LIST = ('host1:443', 'host2:443');`

OneStream-side setup (one Business Rule + one Data Adapter): `onestream-business-rules/README.md`.

## 7. Maker-checker (developer changes need admin approval)

The service spec sets `AUTH_ENABLED=true`, `AUTH_STRATEGY=snowflake` and `APP_ADMINS=GANIRUDH`.

- Users sign in to the public endpoint with Snowflake. The app reads the Snowflake user name from the
  `Sf-Context-Current-User` header that SPCS ingress sets (and overwrites if a browser sends it).
- `APP_ADMINS` (comma-separated Snowflake user names) are admins: their edits apply directly, they
  approve or decline change requests, and only they can push to OneStream. Everyone else is a developer.
- A developer's edits are saved into their draft change request and flagged in the hierarchy
  (Pending Add / Edit / Move / Delete). Imports into an existing project, version/snapshot restores and
  dimension create/rename/delete are stored and run only when approved.
- Exports (OneStream deploy and bulk export, file downloads, release packages) contain approved
  metadata only. With `workflows.requireApprovalForDeploy: true`, a OneStream commit is refused while a
  submitted change request for the project is still undecided.
- To add or change admins, edit `APP_ADMINS` and apply the spec with `ALTER SERVICE ... FROM SPECIFICATION`.
  Other role changes can be made in the app under Users & Roles.
- Every user needs a role that holds `SERVICE ROLE DIMBUILDER_APP.APP.SR_OS_METADATABUILDER!ALL_ENDPOINTS_USAGE`
  (see the GRANT examples at the end of `02_service.sql`).

For a local run that behaves the same way: `AUTH_ENABLED=true AUTH_STRATEGY=snowflake DEV_USER=SKAMMILI npm run dev`
(`DEV_USER` is ignored when `NODE_ENV=production`).
