# Plan: OneStream Integration - Final Design

## 1. Decisions locked in

| Area | Decision |
|---|---|
| Authentication | Azure AD (OAuth2) against self-hosted OneStream at `os9azure.companyname.com` |
| Metadata processing | Custom OneStream Business Rules + Data Management Sequences (no ACM) |
| File transport | Azure Blob Storage (new storage account/container to be provisioned) |
| Trigger | On-demand REST call now; scheduled sync added later via the existing dormant `jobScheduler` |
| Secret storage | Local AES-256 encryption, master key from an environment variable |
| Business Rule authorship | Drafted with this app's help; deployed, compiled, and wired into a DM Sequence by someone with OneStream Business Rules editor access |
| Test environment | Production only — no sandbox currently available (see Section 5, risk mitigation) |

## 2. How it works, end to end

**Push (our metadata into OneStream):** the app builds the OneStream-format XML (already working) and uploads it to an Azure Blob Storage container. The app then authenticates to OneStream via Azure AD, logs on (`Authentication/Logon`), opens the target application (`Application/OpenApplication`), and calls `DataManagement/ExecuteSequence` naming the "load" sequence. That sequence runs a Business Rule which downloads the file from Blob Storage, parses it, and creates/updates the actual dimension members and hierarchy inside OneStream via OneStream's internal metadata API. The app polls the sequence status until it completes and records the result.

**Pull (OneStream's metadata into our app):** same login chain, but the app triggers an "extract" sequence instead. The Business Rule for that sequence reads OneStream's current members and hierarchy, builds the same XML format, and uploads it to Blob Storage. The app polls for completion, downloads the file, parses it, and shows a preview of what would change before anything is committed into a project.

**Why it works this way:** OneStream's REST API has no endpoint that reads or writes dimension data directly — it can only trigger automation already configured inside OneStream. So the file has to travel through a shared location both sides can reach (Azure Blob Storage), and the logic that actually understands the file has to live inside OneStream as a Business Rule.

## 3. Two-sided work breakdown

### OneStream side (your team/admin)
1. Confirm Azure AD is actually configured for REST API authentication on the OneStream Application Server (not just assumed from hosting on Azure infrastructure).
2. Take the load/extract Business Rule code (drafted collaboratively, see Section 4) and paste it into the OneStream Business Rules editor, fix any version-specific compile issues, and validate it compiles.
3. Wire the compiled rules into two Data Management Sequences (load, extract) and record their exact names for our environment configuration.
4. Provision a service account/Azure AD app registration scoped only to opening this application and running these two sequences.
5. Confirm whether OneStream's "Copy Application" feature (or equivalent) is available to create a temporary test copy before the first real run against production (see Section 5).

### App side (this app's implementation scope)
1. Local AES-256 secret vault; encrypt environment credentials (OneStream Azure AD secret, Azure Blob Storage credential) at rest.
2. Azure AD auth chain: acquire token -> `Authentication/Logon` -> `Application/OpenApplication` -> SessionInfo caching.
3. Azure Blob Storage client: upload (push) / download (pull), one container with `push/` and `pull/` prefixes per environment.
4. `ExecuteSequence` trigger + status polling, parameterized by load/extract sequence names stored per environment.
5. Wire pull -> parse -> preview/commit into a project (new project or reseed existing, with version snapshot + audit).
6. In-app dry-run: diff the outgoing XML against the most recently pulled OneStream state before triggering the load sequence — this is our safety net given there is no OneStream-side sandbox.
7. Scheduled sync (later): start the dormant `jobScheduler`, add `sync_pull` alongside the existing `sync_push`.
8. Environments UI: configure Azure AD credentials, Blob Storage connection, sequence names; run test-connection, pull (preview then commit), push (dry-run then load); show deployment/sync history.

## 4. Business Rule collaboration

I will draft the load and extract Business Rule logic (typically VB.NET or C# in OneStream) covering: reading the Blob-staged XML, mapping it to `BRApi.Metadata` calls per dimension type (members, relationships, properties), error handling, and building the extract XML in the reverse direction. Your OneStream developer/admin takes that draft, adapts it to your exact OneStream version's Business Rule API surface, compiles it inside OneStream, and configures the Data Management Sequence around it. This is a collaborative handoff, not a one-sided deliverable — I cannot compile, validate, or deploy code directly into your OneStream instance.

## 5. Risk: no sandbox environment

Testing this against production only, with no isolated copy, means the first real execution of a new Business Rule touches live dimension data. Mitigation, in priority order:
1. **Preferred:** ask your OneStream admin whether "Copy Application" (or an equivalent backup/restore-based clone) can create a temporary test copy of the application. This is the standard OneStream mechanism for exactly this situation and doesn't require a new license.
2. **If unavailable:** rely on the in-app dry-run diff (Section 3, app-side item 6) before every push, and run the first few real pushes against a disposable, non-critical member (e.g. an unused UD8 member) rather than Account/Entity hierarchy, to validate the Business Rule's behavior with minimal blast radius.
3. Either way, do not enable scheduled/automatic push until manual on-demand pushes have been verified successful multiple times.

## 6. Sequencing
1. Secret vault + encryption (no OneStream/Azure dependency — start immediately).
2. Confirm Azure AD REST auth is actually enabled on OneStream; confirm Copy Application availability.
3. Provision Azure Blob Storage account/container.
4. Build the Azure AD auth chain and Blob Storage client against real credentials.
5. Draft Business Rules collaboratively; hand off for OneStream-side deployment.
6. Build `ExecuteSequence` trigger/polling once sequence names exist.
7. Wire pull -> preview -> commit; add push dry-run.
8. First production test: disposable member push/pull, verify round-trip.
9. Scheduled sync + Environments UI polish, once manual flow is proven reliable.

## 7. Verification
- Unit test the Blob Storage client and `ExecuteSequence` trigger against mocks before any real OneStream call.
- Confirm no secrets appear in logs, error messages, or API responses.
- First real test uses a disposable, non-critical member (per Section 5) — verify it appears correctly in OneStream, then pull it back and confirm the parsed result matches exactly.
- Only after several successful manual runs, enable scheduled sync.

## 8. Critical files
- New: `src/server/connectors/onestream/blobTransport.ts` — Azure Blob Storage upload/download client.
- New: `src/server/connectors/onestream/processing/executeSequence.ts` — `ExecuteSequence` trigger + status poll.
- [src/server/connectors/onestream/httpClient.ts](src/server/connectors/onestream/httpClient.ts) — Azure AD token acquisition + `Logon`/`OpenApplication` chain.
- [src/server/routes/environments.ts](src/server/routes/environments.ts) — wire pull->import, dry-run for push, Azure/sequence config per environment.
- [src/server/db/repositories.ts](src/server/db/repositories.ts) — AES-256 secret encryption around the environments repo.
- [src/shared/xmlExport.ts](src/shared/xmlExport.ts) / [src/shared/xmlImport.ts](src/shared/xmlImport.ts) — unchanged, reused as-is.
- OneStream-side (outside this repo): the two Business Rules and their Data Management Sequences, co-drafted per Section 4.
