
# Plan: Make XML export exactly match OneStream's format for every dimension type, dynamically

## Context

You shared 8 reference files, each a real OneStream export for one dimension:
- `092505Z` → Scenario (CorpScenarios)
- `092559Z` → Account (CorpAccounts)
- `092451Z` → Entity (Entity_C)
- `092625Z` → Flow (Flow_Corp)
- `092731Z` → UD1 (Finance_UD1 — customer dimension)
- `092801Z` → UD2 (Location_CNG_Original)
- `092818Z` → UD3 (Finance_UD3 — product dimension)
- `092828Z` → UD8 (RCM_DynamicCalcs)

I compared each against our current schema/dictionary (`src/shared/dimensionSchemas.ts`, `src/shared/oneStreamPropertyDictionary.ts`, `src/shared/xmlExport.ts`).

## Key finding: "different properties for different dims" is even more granular than dimension TYPE

Scenario, Account, and Entity are already very close (from earlier fixes today — Entity was a perfect 0-diff match). Flow is already close.

The **big new finding**: among UD1, UD2, UD3, and UD8 — which today all share ONE generic schema (`createUdSchema`) — only **UD1** (Finance_UD1) has `UD2Constraint`...`UD8Constraint` and `UD2Default`...`UD8Default` properties (values like `"root"` / `"None"`). UD2, UD3, and UD8 have **none** of these at all — not even blank. This confirms: some UD dimensions in your OneStream app are configured as "constraint/attribute" dimensions (cross-referencing other UD dimensions) and some aren't, and this varies per dimension **instance**, not by UD-slot-number rule.

## Design principle (the "dynamic" part)

We can't know which UD dimension needs constraint fields without either (a) the source data having those columns populated, or (b) a Property Default telling us to fill them. So the fix is:

1. **Schema**: Add the full possible set of `UDx Constraint` / `UDx Default` fields (for every *other* UD number, dynamically computed — not hardcoded per UD1/UD2/etc.) to the generic UD schema, so any UD dimension *can* carry this data if present.
2. **Dictionary**: Mark these fields `emitWhenBlank: false` — so a UD dimension with no data for them (UD2, UD3, UD8) naturally exports without them (matching reality), while a UD dimension whose data/defaults populate them (UD1) exports with them.
3. **Property Defaults**: Seed catalog rows for `UD1` dimension type with the observed default values (`root` for constraints, `None` for defaults) so they show up on the Property Defaults page and auto-fill for UD1-type dimensions, without affecting UD2/UD3/UD8.

This mirrors the exact pattern already proven for `Text2`-`Text8` (global field exists, `emitWhenBlank:false`, only shows when populated) and for the missing `Aggregation Weight` default (added a catalog row scoped to the dimension type that needed it).

## Steps

### 1. `src/shared/dimensionSchemas.ts` — make `createUdSchema` generate constraint/default fields dynamically
Change the function signature/body so that for a given `dimensionType` (e.g. "UD1"), it programmatically adds `text("UDx Constraint")` / `text("UDx Default")` fields for every UD number 1–8 **except itself**. This replaces any hardcoded list and automatically scales if OneStream ever adds more UD slots.

### 2. `src/shared/oneStreamPropertyDictionary.ts` — dictionary entries for the new fields
For each of the dynamically-generated `UDx Constraint`/`UDx Default` field names (across all UD dimension types), ensure a dictionary entry exists with:
- Correct `xmlName` (`UD2Constraint`, `UD2Default`, etc. — already have `cubeType` varying-context mapping from `KNOWN_VARYING_CONTEXT_BY_XML_NAME`, confirmed present)
- `emitWhenBlank: false`

Reuse the same `Array.from({length: 8})`-style generator pattern already used for `Text1`-`Text8`, adapted to skip self-reference per dimension type (or generate for all UD types generically, since `emitWhenBlank` handles the suppression regardless of type).

### 3. `config/builtInPropertyDefaults.json` + live DB — seed defaults for UD1
Add catalog rows: `dimensionType: "UD1"`, `targetLevel: "member"`, for each `UDx Constraint` (default `"root"`) and `UDx Default` (default `"None"`) property — matching the exact reference values. Insert corresponding rows into `data/app.db` directly (same one-time-seed pattern used for `IsAttributeMember` and `Aggregation Weight` earlier today), since the seed table won't auto-populate on an existing non-empty table.

### 4. Verify remaining fields per dimension type
Quick pass to confirm no other gaps exist for Flow, Scenario, Account (largely already fixed today) using the same reference files — this is verification, not new design work, since those were addressed in earlier turns.

### 5. CSV/XLSX — no separate changes needed
Confirmed via grep: `metadataCsvImport.ts`, `metadataCsvMapping.ts`, `xlsxExport.ts`, `bulkUpdate.ts`, `validationEngine.ts` all call `getDimensionSchema()` from the same `dimensionSchemas.ts`. Once the schema is updated, CSV import/export and XLSX automatically pick up the new fields — single source of truth, no duplicate logic to maintain.

### 6. Verification — round-trip diff against all 8 files
For each of the 8 reference files: import into our pipeline → export back out → structural diff (property names + attributes, per member, per relationship) against the original. Target: 0 diffs (or explicitly-justified minimal diffs, per your "less is fine, not more" rule from earlier).

### 7. Full test suite + cleanup
`npx tsc --noEmit`, run `xmlExport.test.ts`, `xmlImport.test.ts`, `xmlRoundTripCertification.test.ts`, `onestreamXmlFixtures.test.ts`, `appConfig.test.ts`. Delete any temp verification scripts.

## What this achieves
- XML export for every dimension type matches OneStream's real format, driven by data/defaults rather than hardcoded per-file patches.
- Property Defaults page shows every property relevant to each dimension type, including the newly-discovered UD constraint/default fields.
- CSV import/export and XLSX stay in sync automatically since everything flows from one schema definition.
- No OneStream load errors, verified via structural diff against your real reference exports (not just "it compiles").
