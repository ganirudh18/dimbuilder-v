# Plan: Ways to Build OneStream Import/Export

## 1. Context recap (confirmed from OneStream docs, not assumption)

OneStream's entire REST API is four families: `Authentication` (Logon), `Application` (OpenApplication), `DataManagement` (ExecuteSequence/ExecuteStep), `DataProvider` (read-only JSON from adapters/Cube Views). None of them read or write dimension metadata directly. `ExecuteSequence` only **triggers automation you already have configured in OneStream** — it does not carry the metadata payload itself.

This means "connecting our app to OneStream" is really two separable problems:
1. **How does the metadata payload physically move** between our app and OneStream (a file, since there's no metadata REST body for it)?
2. **How does OneStream process that payload** once it arrives (ACM's built-in staging/workflow, or custom Business Rules)?

Our app's job is the same either way: produce/consume the OneStream XML (already built — [src/shared/xmlExport.ts](src/shared/xmlExport.ts) / [src/shared/xmlImport.ts](src/shared/xmlImport.ts)) and call the REST auth chain + `ExecuteSequence` to kick off processing. What changes per option is *where the file goes* and *what runs on the OneStream side*.

Both "Not sure" answers you gave are fine — the design below is deliberately pluggable so we don't have to wait for those answers to start building.

## 2. Option matrix

### A. OneStream-side processing (how the file becomes dimension changes)

| Option | Description | Effort | Depends on |
|---|---|---|---|
| **A1. ACM-native** | Reuse Application Control Manager's default "Metadata Import" DM Group + staging tables + approval workflow. Our app just needs to produce the file/format ACM's connector expects. | Low on OneStream side (already built by OneStream) | ACM must be licensed/installed |
| **A2. Custom Business Rules + DM Sequence** | A OneStream developer writes Business Rules that read a staged file and call the Metadata Business Rule API (`BRApi.Metadata`) to create/update members and relationships, wired into a custom DM Sequence for load, and a companion sequence for extract. | Medium-high, one-time OneStream-side build | Needs someone with OneStream Business Rules development access (in-house or implementation partner) |
| **A3. Governed request workflow (ACM), no direct auto-commit** | Same as A1 but treat every push as a *request* requiring human approval in ACM before commit — safer for production metadata changes. | Low extra effort, adds a manual approval step | ACM |

### B. File transport (how the payload physically reaches/leaves OneStream)

| Option | Description | Effort | Depends on |
|---|---|---|---|
| **B1. Shared network drive (UNC/SMB)** | Our app writes/reads directly to a network path both the app server and OneStream server can reach. Business Rules read/write that same path. | Low if network already allows it | Network line-of-sight between app host and OneStream host |
| **B2. SFTP** | Both sides push/pull through an SFTP server. Works across network boundaries/DMZs without direct file-share access. | Low-medium (need SFTP creds/host) | An SFTP endpoint either side can stand up |
| **B3. Cloud object storage (S3/Azure Blob)** | Our app uploads/downloads to a bucket/container; a OneStream Business Rule or connector reads/writes the same location (via REST or a mounted path). | Medium (needs a Business Rule capable of hitting cloud storage, or a sync agent) | Cloud storage account + OneStream-side code able to reach it |
| **B4. OneStream Documents library** | Business Rules write/read files as "Documents" objects inside OneStream itself, avoiding external storage entirely. | Medium (custom Business Rule needed either way) | Same OneStream dev dependency as A2 |

### C. Trigger / orchestration (how the exchange happens)

| Option | Description | Effort | Real-time? |
|---|---|---|---|
| **C1. On-demand REST trigger** | Our app calls `Logon` → `OpenApplication` → `ExecuteSequence` the moment a user clicks Pull/Push, then polls status. | Medium (the auth chain + polling) | Yes, user-initiated |
| **C2. Scheduled batch, REST-triggered** | Same chain, run on a cron via the existing (dormant) `jobScheduler`. | Low once C1 exists | Near-real-time (interval-based) |
| **C3. Scheduled batch, no REST at all** | Our app just drops/picks up files on a schedule; a OneStream-side schedule (its own Task Scheduler, not our REST call) processes them independently. No `ExecuteSequence` call from our side. | Lowest engineering effort | Slowest, least visibility (we can't see success/failure without a separate status file or DB check) |

## 3. Recommended combination (pluggable, doesn't block on the unknowns)

Build the connector so **A** and **B** are each swappable strategies behind an interface, and default to **C1 + C2** (on-demand now, scheduled later) since that's the only combination giving us pass/fail feedback in the UI:

```mermaid
flowchart TB
  App[dimbuilder connector]
  FT["FileTransport interface"]
  OSA["OneStreamProcessing interface"]
  UNC[UNC/SMB impl]
  SFTP[SFTP impl]
  Cloud[Cloud storage impl]
  ACM[ACM-native impl]
  Custom[Custom BR impl]
  App --> FT
  App --> OSA
  FT --> UNC
  FT --> SFTP
  FT --> Cloud
  OSA --> ACM
  OSA --> Custom
```

This way, whichever answer comes back from your OneStream/infra team, we implement one adapter, not a redesign. The REST auth chain (`Logon`/`OpenApplication`/`ExecuteSequence`) and our XML build/parse logic stay identical regardless of A/B choice.

**Concretely for push:** build XML (existing) -> `FileTransport.write(xml)` -> `Logon`/`OpenApplication` -> `ExecuteSequence(loadSequenceName)` -> poll status -> record deployment result.
**Concretely for pull:** `Logon`/`OpenApplication` -> `ExecuteSequence(extractSequenceName)` -> poll status -> `FileTransport.read()` -> `parseOneStreamXml` -> preview/commit.

## 4. Resolving the two open unknowns (do this in parallel with early build phases, not before)

- **ACM licensing:** ask whoever owns the OneStream admin console — Application Menu / Solution Exchange will show "Application Control Manager" if installed, or check with your OneStream account rep/implementation partner. This determines whether Phase B1 (below) starts with A1 or A2.
- **File transport reachability:** ask your network/infra team whether the host running this app can reach the OneStream application server's file system (B1), or whether an SFTP/cloud intermediary is required (B2/B3). This is a one-question conversation with whoever manages your OneStream hosting (OneStream-hosted vs. self-hosted network team).

Neither answer blocks starting the security foundation (secret vault, auth chain) — only the final choice of concrete `FileTransport`/`OneStreamProcessing` adapter.

## 5. Revised implementation phases

1. **Security foundation** (unchanged from prior plan) — secret vault, encrypted credentials, migration.
2. **Auth chain** — implement `Logon` -> `OpenApplication` SI chaining with pluggable token source (PAT for Cloud, Azure AD/Okta/PingFederate for self-hosted), token/SI caching with expiry.
3. **FileTransport interface + one concrete implementation** — start with whichever of B1/B2/B3 is confirmed reachable; stub the others behind the same interface.
4. **OneStreamProcessing interface** — `pushXml()`/`pullDimensions()` implemented as: write/read via FileTransport + `ExecuteSequence` trigger + status poll. Sequence names configurable per environment (works for both A1-ACM and A2-custom, since both expose a DM Sequence name to call).
5. **Wire pull -> preview -> commit** into a project (as in the original plan).
6. **Dry-run/preview for push**, **scheduled sync** via the existing dormant `jobScheduler`.
7. **Environments UI** to configure: auth mode, file transport type + connection details, sequence names, and to run test-connection/pull/push with visible status.

## 6. Verification
- Unit test each `FileTransport`/`OneStreamProcessing` implementation against a mock/local double before touching real OneStream.
- Integration test the full push/pull loop against a **sandbox OneStream app** once ACM/transport answers are known.
- Confirm no secrets appear in logs, error messages, or API responses at every phase (same as prior plan).

## 7. Critical files
- New: `src/server/connectors/onestream/fileTransport/` — pluggable file transport implementations.
- New: `src/server/connectors/onestream/processing/` — ACM-native vs custom-BR trigger implementations (both just call `ExecuteSequence` with different sequence names/params, so this may end up being a thin config difference rather than separate code paths).
- [src/server/connectors/onestream/httpClient.ts](src/server/connectors/onestream/httpClient.ts) — auth chain (`Logon`/`OpenApplication`/`ExecuteSequence`/poll).
- [src/server/routes/environments.ts](src/server/routes/environments.ts) — exposes transport/sequence config per environment.
- Everything from the original plan's Phase A (secret vault, encryption) still applies unchanged.
