# Plan: OneStream Connection via Business Rules + Documents Library

## 1. Decision summary

Chosen combination from the option matrix:
- **Processing (A2):** Custom OneStream Business Rules + a custom Data Management Sequence — no ACM dependency.
- **Transport (B4):** OneStream Documents library — files live inside OneStream itself, no external file share/SFTP/cloud storage needed.
- **Trigger (C1 + C2):** On-demand REST trigger now, scheduled sync later via the existing dormant `jobScheduler`.

This is the cleanest combination from our app's side because everything happens through the REST auth chain and `ExecuteSequence` — there's no separate network path to configure (no UNC/SMB/SFTP/cloud credentials). The tradeoff: all of the metadata-processing logic (reading the XML, diffing, creating/updating members and relationships, writing the extract back to Documents) has to be built as OneStream Business Rules, which is real development work on the OneStream side that our app cannot do for you.

## 2. Architecture

```mermaid
flowchart TB
  subgraph app [dimbuilder]
    UI[Environments UI]
    Conn[OneStream Connector]
    Vault[Secret Vault]
    XML["xmlExport / xmlImport"]
  end
  subgraph os [OneStream]
    Auth["Authentication/Logon"]
    OpenApp["Application/OpenApplication"]
    DM["DataManagement/ExecuteSequence"]
    BR["Custom Business Rules"]
    Docs["Documents Library"]
  end
  UI --> Conn
  Conn --> Vault
  XML --> Conn
  Conn -->|"1 get token"| Auth
  Conn -->|"2 open application"| OpenApp
  Conn -->|"3a push: write XML"| Docs
  Conn -->|"3b trigger load sequence"| DM
  DM --> BR
  BR -->|"reads"| Docs
  BR -->|"creates/updates members, relationships"| os
  Conn -->|"4 pull: trigger extract sequence"| DM
  BR -->|"writes extract"| Docs
  Conn -->|"5 pull: read extract file"| Docs
  Docs --> XML
```

**Push flow:** build XML (existing) -> write it as a Document in OneStream -> `Logon`/`OpenApplication` -> `ExecuteSequence(loadSequenceName)` -> poll status -> Business Rule reads the Document, diffs against existing members/relationships, applies changes -> record deployment result.

**Pull flow:** `Logon`/`OpenApplication` -> `ExecuteSequence(extractSequenceName)` -> Business Rule writes current dimension state as a Document -> poll status -> our app reads that Document -> `parseOneStreamXml` -> preview/commit into a project.

## 3. Two-sided work breakdown

### OneStream-side (not something this app's code can do — needs a OneStream Business Rules developer, in-house or partner)
1. **Load Business Rule + DM Sequence:** reads the XML Document our app wrote, parses it, and for each dimension type calls the Metadata Business Rule API (`BRApi.Metadata`) to create/update members and relationships. Should return a structured success/failure/diff result (not just true/false) so our app can show meaningful status.
2. **Extract Business Rule + DM Sequence:** reads current members/relationships for requested dimension type(s) via `BRApi.Metadata`, builds an XML document matching our schema, writes it to the Documents library.
3. **Documents library convention:** a fixed folder/naming convention (e.g. `/Integrations/dimbuilder/push/{environmentId}/{timestamp}.xml` and `/Integrations/dimbuilder/pull/{environmentId}/{timestamp}.xml`) that both the Business Rules and our app's Documents client agree on.
4. **Service account/role:** scoped to open the target application and execute these two sequences — avoid granting Administrator-level access (the broad `DataProvider` SQL/method-command privilege isn't needed here at all since we're not using DataProvider).
5. **Auth provider setup:** PAT (if OneStream Cloud) or Azure AD/Okta/PingFederate app registration (if self-hosted) for the service account.
6. **Sandbox/non-prod OneStream app** for testing before this touches production metadata.

### Our app-side (this plan's implementation scope)
1. Secret vault + encrypted environment credentials (unchanged from the original plan — do this first regardless of transport/processing choice).
2. Auth chain: `Logon` -> `OpenApplication` SI chaining, pluggable token source, caching/expiry.
3. `DocumentsTransport`: a client for writing/reading files via the Documents library. **Open question to resolve during build:** the REST API reference we reviewed (Authentication/Application/DataManagement/DataProvider) does not show a dedicated "upload/download Document" endpoint — this likely has to go through a Business Rule exposed via `ExecuteStep`/`ExecuteSequence` that accepts/returns the file content as a parameter, or the Documents API may only be reachable from within Business Rules, not directly over REST. **This must be confirmed with whoever builds the Business Rules** before finalizing `DocumentsTransport`'s exact request shape — flag this early in the OneStream-side kickoff conversation.
4. `OneStreamProcessing` trigger: `pushXml()`/`pullDimensions()` = `ExecuteSequence` with the load/extract sequence names (configurable per environment) + status polling.
5. Wire pull -> `parseOneStreamXmlFromStream` -> preview/commit into a project (new project or reseed existing, with version snapshot + audit).
6. Dry-run for push: diff our outgoing XML against the most recently pulled OneStream state *in our app*, before triggering the load sequence (do not depend on OneStream computing the diff — safer and fully within our control).
7. Scheduled sync: start the existing dormant `jobScheduler`, add `sync_pull` alongside `sync_push`.
8. Environments UI: configure auth mode, Document folder paths, load/extract sequence names; run test-connection, pull (preview then commit), push (dry-run then load); show deployment/sync history and status.

## 4. Sequencing

1. Security foundation (secret vault + encryption) — no OneStream dependency, start immediately.
2. Auth chain (`Logon`/`OpenApplication`) against a sandbox app, using whichever auth mode your OneStream admin confirms.
3. In parallel: hand off the Business Rules + Documents convention spec (section 3, OneStream-side items 1-3) to your OneStream developer/partner.
4. Once the Business Rules exist in sandbox: build `DocumentsTransport` and `OneStreamProcessing` against them, confirming the exact call shape.
5. Wire pull -> preview -> commit; add push dry-run.
6. Scheduled sync + Environments UI polish.
7. Test end-to-end in sandbox, then promote to production OneStream app.

## 5. Verification
- Unit test `DocumentsTransport`/`OneStreamProcessing` against a mock double before any real OneStream call.
- Integration test full push/pull loop against the sandbox OneStream app once the Business Rules are deployed there.
- Confirm the Business Rules' diff/error output surfaces usefully in our deployment records (not just success/failure).
- Confirm no secrets appear in logs, error messages, or API responses.
- Manual acceptance test: push a small test dimension change, verify it appears correctly in OneStream; pull it back and verify our app's parsed result matches.

## 6. Critical files
- New: `src/server/connectors/onestream/documentsTransport.ts` — Documents library read/write client (shape pending confirmation from OneStream-side Business Rule design).
- New: `src/server/connectors/onestream/processing/executeSequence.ts` — `ExecuteSequence` trigger + status poll, parameterized by load/extract sequence names.
- [src/server/connectors/onestream/httpClient.ts](src/server/connectors/onestream/httpClient.ts) — rewrite auth chain (`Logon`/`OpenApplication`).
- [src/server/routes/environments.ts](src/server/routes/environments.ts) — wire pull->import, dry-run for push, expose Document paths/sequence names per environment.
- [src/server/db/repositories.ts](src/server/db/repositories.ts) — secret encryption around environments repo.
- [src/server/scheduler/jobScheduler.ts](src/server/scheduler/jobScheduler.ts) + [src/server/index.ts](src/server/index.ts) — start scheduler, add `sync_pull`.
- [src/shared/xmlExport.ts](src/shared/xmlExport.ts) / [src/shared/xmlImport.ts](src/shared/xmlImport.ts) — unchanged, reused as-is.

## 7. Open item requiring OneStream-side confirmation before Phase 3 finalizes
The exact mechanism for reading/writing a Document via REST (vs. only from inside a Business Rule) is not confirmed from the public API reference. Resolve this with your Business Rules developer as the first design conversation — it determines whether `DocumentsTransport` calls a REST endpoint directly or always goes through an `ExecuteStep`/`ExecuteSequence` wrapper that passes file content as a parameter.
