# DimBuilder <-> OneStream setup (OneStream Cloud 9.3, application General_Demo)

DimBuilder (Snowflake SPCS) calls OneStream's REST API directly. OneStream needs **one Business Rule and one Data Adapter**; it never calls out to Snowflake, Azure Blob, or anything else.

```
DimBuilder (SPCS) --HTTPS + PAT--> /OneStreamApi/api/DataProvider/GetAdoDataSetForAdapter
                                   -> Data Adapter "DimBuilder_Api" -> BR "DimBuilder_MetadataService"
```

## 1. Personal access token (PAT)
1. Sign in to `https://partner-spauldingridge.onestreamcloud.com` and open the **Identity & Access Management Portal** > **Manage Personal Access Tokens**.
2. Create a token for a user that can open **General_Demo**, read dimensions, use the DimBuilder adapter, and (for export only) maintain metadata.
3. Note the expiry date. Paste the token only into DimBuilder's Environments form (it is stored encrypted).

## 2. Business Rule
1. **Application > Tools > Business Rules > Dashboard DataSet** > Create **`DimBuilder_MetadataService`** (VB.NET).
2. Paste the contents of [`DimBuilder_MetadataService.vb`](DimBuilder_MetadataService.vb) and **Compile**.
   - If a call in the `Metadata writes` region does not compile on 9.3, fix only that region (IntelliSense shows the exact signatures). Import works without it.
   - If `GZipStream` is not found, add `System.IO.Compression` under the rule's Referenced Assemblies.

## 3. Data Adapter
**Application > Presentation > Workspaces > Default > Data Adapters** > Create **`DimBuilder_Api`**:

| Setting | Value |
|---|---|
| Command Type | Method |
| Method Type | Business Rule |
| Method Query | `{DimBuilder_MetadataService}{DimBuilderApi}{Op=|!DB_Op!|, Arg1=|!DB_Arg1!|, Arg2=|!DB_Arg2!|, Arg3=|!DB_Arg3!|}` |
| Results Table Name | `Result` |

The adapter must be in the **Default** workspace (application level), because DimBuilder calls it with `IsSystemLevel = false` and no workspace name.

## 4. DimBuilder environment
Environments tab > **Add Environment**:

| Field | Value |
|---|---|
| Name | `OS Cloud - General_Demo` |
| Web Server URL | `https://partner-spauldingridge.onestreamcloud.com/OneStreamWeb` |
| REST API URL | blank (derived: `.../OneStreamApi`) |
| Application | `General_Demo` |
| Authentication | OneStream Personal Access Token |
| Adapter | `DimBuilder_Api` |

Click **Diagnose**. All five steps should be green: Configuration, Credentials, Logon, OpenApplication, DimBuilder adapter (Ping).

## 5. Use it
- **Import from OneStream** (Import dialog or Environments tab): pick dimensions, preview, commit into a new or existing project. Uses OneStream's native metadata extract, so members, properties and hierarchy come across exactly as Load/Extract would produce them.
- **Validate in OneStream** then **Export to OneStream** (Environments tab with a project open): uploads the project XML, OneStream checks it (nothing saved), then applies it after confirmation.

## Current limits of Export (v1)
- Writes members (create + description) and parent/child relationships. Never deletes.
- Member properties and non-default aggregation weights are **reported as warnings, not written**. Use DimBuilder's XML export + OneStream Load/Extract for property changes until v2.
- Target dimensions must already exist in OneStream.

## Large applications (hundreds of MB to 10 GB+)
Updating `DimBuilder_MetadataService` (paste the new version and compile) is the **only** OneStream change. The adapter `DimBuilder_Api` stays exactly as it is, and no extra Business Rule, Data Management sequence, firewall rule or storage is needed.

| DimBuilder action | What happens |
|---|---|
| Import, estimated > 20 MB (member count x 3.7 KB) | `StartJob` + one `ExtractStep` per dimension. OneStream cuts each dimension into self-contained XML parts of 5,000 members, stored in `XFW_DimBuilder_Transfer`. DimBuilder downloads parts one at a time (`GetPart`), archives them to the Snowflake stage, loads them into a hidden staging project, then swaps them into the target project in one step. It can be cancelled and resumed. |
| Export - "Changes only" (default) | `mode=fingerprint` job returns a hash, description and parents per member. DimBuilder sends only new or changed members and missing relationships, in batches of 500 through the existing `PutChunk` + `Apply`. "Validate" is checked locally against that live OneStream state and writes nothing. |
| Check drift / Sync changes / Schedule | A fingerprint job compared with the previous run gives members added, changed or removed in OneStream. Sync pulls only those members (`filter=1`). Schedules run every 5 minutes by default. |

New OneStream tables (created automatically): `XFW_DimBuilder_Jobs`, `XFW_DimBuilder_Filter`. Rows older than 1–2 days are purged automatically.

Limit to know: one `ExtractStep` extracts a whole dimension inside a single REST call. A single dimension with several million members may need a longer gateway timeout. Everything else scales with the number of parts, not the total size.

## Troubleshooting
| Diagnose step fails | Likely cause |
|---|---|
| Logon - could not reach host / DNS | SPCS egress rule does not include `partner-spauldingridge.onestreamcloud.com:443` |
| Logon - HTTP 401/403 | PAT wrong, expired, or revoked |
| OpenApplication | Application name differs, or the PAT user has no access to General_Demo |
| DimBuilder adapter - HTTP 4xx/500 | Adapter name/workspace, Method Query, or BR not compiled |
| DimBuilder adapter - "Unknown operation ''" | Substitution variables are not reaching the rule: re-check the Method Query `|!DB_Op!|` syntax |

The legacy files `DimBuilder_MetadataExtract.vb` / `DimBuilder_MetadataLoad.vb` (Azure Blob + Data Management sequence) are only used by environments that still have a Blob SAS URL configured.
