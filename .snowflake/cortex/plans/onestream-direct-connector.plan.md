# Plan: Direct OneStream Connection (Import + Export)

## 1. Context

The app already has a substantial (but non-functional) integration scaffold. This plan hardens and completes it rather than starting fresh.

**What already exists:**
- Environment CRUD + admin gating: [src/server/routes/environments.ts](src/server/routes/environments.ts) — `/api/environments` with `test-connection`, `pull`, `deploy`, `deployments`, promotion pipelines, sync-status.
- Connector factory: [src/server/connectors/onestream/index.ts](src/server/connectors/onestream/index.ts) returns a mock client or the HTTP client.
- **Skeleton REST client**: [src/server/connectors/onestream/httpClient.ts](src/server/connectors/onestream/httpClient.ts) — hardcoded OAuth2 client-credentials against `/connect/token` (scope `OneStreamAPI`) and **fictional endpoints** `/api/v1/health`, `/api/v1/dimensions/export`, `/api/v1/dimensions/import`. These do not exist in OneStream.
- The true data contract already works locally: XML import parser [src/shared/xmlImport.ts](src/shared/xmlImport.ts) and exporter [src/shared/xmlExport.ts](src/shared/xmlExport.ts) produce/consume the real `OneStreamXF/metadataRoot/dimensions` format with round-trip fidelity.
- A dormant in-process scheduler with a `sync_push` action already defined: [src/server/scheduler/jobScheduler.ts](src/server/scheduler/jobScheduler.ts) — **never started** in [src/server/index.ts](src/server/index.ts).

**Critical gaps (the actual work):**
1. **Wrong API model.** OneStream has no generic dimension export/import REST endpoint. Its Web API authenticates then executes **Data Management (DM) Sequences/Steps**; metadata moves via file load/extract driven by those sequences. The client must be rewritten to this model.
2. **Secrets stored in plaintext.** `environments.client_secret TEXT` ([schema.ts](src/server/db/schema.ts) ~line 387), redacted only at the API response layer (`mapEnvironmentSafe`). Not encrypted at rest.
3. **Auth is hardcoded** to client-credentials; you asked to consider all options (client credentials, Azure AD/Entra, API key).
4. **Pull is a dead end.** `/pull` returns raw XML but never parses/previews/commits it into a project.
5. **No scheduled sync** and **no dry-run/preview** for either direction.

### OneStream integration model (grounded in OneStream 9.x REST API docs)

```mermaid
flowchart LR
  subgraph app [dimbuilder]
    UI[Environments UI]
    Conn[OneStream Connector]
    Sec[Secret Provider]
    XML[xmlImport / xmlExport]
    Sched[jobScheduler]
  end
  subgraph os [OneStream Web API]
    Auth[Auth / token]
    DM[DataManagement ExecuteSequence]
    Files[File upload / extract]
  end
  UI --> Conn
  Sched --> Conn
  Conn --> Sec
  Conn -->|"1. get token"| Auth
  Conn -->|"push: upload XML file"| Files
  Conn -->|"2. run load sequence"| DM
  Conn -->|"pull: run extract sequence"| DM
  Conn -->|"download extract file"| Files
  XML --> Conn
```

- **Push (export):** produce OneStream XML (already done) -> upload file to OneStream -> `ExecuteSequence` a metadata-load DM sequence -> poll task status.
- **Pull (import):** `ExecuteSequence` a metadata-extract DM sequence -> download the produced file -> feed into `parseOneStreamXml` -> preview/commit into a project.
- The DM sequence names are **OneStream-side prerequisites** (configurable per environment), not something we can invent.

## 2. Implementation steps

### Phase A - Security foundation (do first)
1. **Secret encryption layer.** Add [src/server/security/secretVault.ts](src/server/security/secretVault.ts) with a `SecretProvider` interface and pluggable implementations (you chose "consider all options"):
   - `LocalAesProvider` (default): AES-256-GCM via Node built-in `crypto`; master key from `DIMBUILDER_SECRET_KEY` env var (or OS keychain), never the DB. Stores `{iv, authTag, ciphertext}`.
   - `EnvOnlyProvider`: never persists; resolves secret from a per-environment env var name.
   - `ExternalVaultProvider` interface stub (Azure Key Vault / AWS Secrets Manager / HashiCorp) storing only a reference — pluggable, one concrete impl optional for v1.
   - Provider selected via config `integrations.onestream.secretProvider`.
2. **Encrypt credentials at rest.** Change the environments repo (`mapEnvironment`/create/update in [src/server/db/repositories.ts](src/server/db/repositories.ts)) to encrypt `clientSecret`/API key on write and decrypt only server-side when building a client. Add a migration in [src/server/db/migrations.ts](src/server/db/migrations.ts) to migrate existing plaintext rows (and rename column to `secret_encrypted`). Keep `mapEnvironmentSafe` redaction unchanged.

### Phase B - Real OneStream connector
3. **Pluggable auth.** Add [src/server/connectors/onestream/auth/](src/server/connectors/onestream/auth) with `getAuthProvider(env)` returning `clientCredentials` (IdentityServer), `azureAd` (Entra token endpoint + resource/scope), or `apiKey` (static bearer/header). Add token caching with expiry. Extend `Environment`/schema with `authMode`, `tokenUrl`, `scope`, `resource`, `tenantId`, `sequenceLoadName`, `sequenceExtractName`.
4. **Rewrite the HTTP client** [src/server/connectors/onestream/httpClient.ts](src/server/connectors/onestream/httpClient.ts) to the real Web API:
   - `testConnection()` -> lightweight authenticated call (token issuance + a benign DM/status call).
   - `executeSequence(name, params)` + `pollStatus(taskId)` against the DataManagement endpoint.
   - `uploadFile()` / `downloadFile()` helpers for the metadata file exchange.
   - `pushXml()` = upload -> executeSequence(load) -> poll. `pullDimensions()` = executeSequence(extract) -> download -> return XML.
   - Harden: request timeouts (AbortController), retry with backoff, TLS verification on, no secret logging, structured errors.

### Phase C - Complete pull -> project
5. **Wire pull to import pipeline.** In [src/server/routes/environments.ts](src/server/routes/environments.ts), extend `/:id/pull` to run the extract, parse via `parseOneStreamXmlFromStream`, then reuse the existing preview/commit path from [src/server/routes/import.ts](src/server/routes/import.ts) (new project or reseed existing with version snapshot + `project.importXml` audit). Add `?preview=true` for dry-run (counts, diffs, warnings — no writes).

### Phase D - Preview + scheduled sync
6. **Dry-run for push.** Add `?preview=true`/`dryRun` to `/:id/deploy` that builds the XML and (optionally) validates against OneStream without committing the load sequence.
7. **Scheduled sync.** Start the scheduler in [src/server/index.ts](src/server/index.ts) (gated by `modules.scheduler`), add a `sync_pull` action beside the existing `sync_push` in [src/server/scheduler/jobScheduler.ts](src/server/scheduler/jobScheduler.ts), and expose schedule CRUD. Record runs via `jobExecutions`.

### Phase E - Frontend + config
8. **Environments UI.** Extend the environments settings screen to choose auth mode, enter the DM sequence names, run test-connection, trigger pull (with preview/diff) and push (with dry-run), and view deployment/sync history. Never render secrets (rely on `mapEnvironmentSafe`).
9. **Config + docs.** Add `integrations.onestream` block to [src/shared/appConfigTypes.ts](src/shared/appConfigTypes.ts) and `config/dimbuilder.yaml` (auth defaults, secret provider, timeouts, allowed hosts). Document OneStream-side prerequisites (the load/extract DM sequences, API user/role, allowed egress host).

## 3. Verification
- **Unit:** secretVault round-trip (encrypt/decrypt, tamper -> auth-tag failure); auth provider token caching/expiry; connector against a mocked OneStream server (nock-style fetch mock) for success/timeout/401/500.
- **Integration:** extend `mock` environment client so pull->preview->commit and push->deploy run end-to-end offline in tests.
- **Migration:** test that existing plaintext secrets migrate and decrypt; `mapEnvironmentSafe` still omits secrets in all list/get responses (assert no secret leaks in API JSON).
- **Manual:** against a real OneStream dev app — test-connection, pull (preview then commit), push (dry-run then load), one scheduled run.
- **Build/type:** run the project's tsc/test scripts (note the existing ~30 pre-existing TS errors documented in memory — do not regress beyond those).
- Run the `sql-verify`/`dbt-verify` agents only if DB query/transform logic changes materially.

## 4. Critical files
- [src/server/connectors/onestream/httpClient.ts](src/server/connectors/onestream/httpClient.ts) - rewrite to real DataManagement Web API + file exchange.
- [src/server/routes/environments.ts](src/server/routes/environments.ts) - wire pull->import, add preview/dry-run.
- [src/server/db/repositories.ts](src/server/db/repositories.ts) - encrypt/decrypt secrets around the environments repo.
- [src/server/scheduler/jobScheduler.ts](src/server/scheduler/jobScheduler.ts) + [src/server/index.ts](src/server/index.ts) - start scheduler, add `sync_pull`.
- [src/shared/xmlImport.ts](src/shared/xmlImport.ts) / [src/shared/xmlExport.ts](src/shared/xmlExport.ts) - reused as the data contract (no change expected).

## 5. Notes
- **OneStream-side prerequisites (out of app scope):** an API service account/role, two DM sequences (metadata extract + metadata load), and network egress allow-listing to the OneStream host. The app stores sequence names per environment.
- **PDF:** I can generate a PDF of this design (via the html-authoring/pdf path) once you approve and switch out of plan mode, since producing it requires writing a file.
