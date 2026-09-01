# Asset Pipeline

This context describes how screenplay evidence becomes the asset catalog consumed by production and generation workflows.

## Language

**Candidate Queue**:
Per-episode visual asset candidates extracted from the screenplay, including any available appearance setting and source evidence.

**Merge Result**:
The cross-episode grouping proposed by block-by-block identity and visual-form resolution. It can still require human review.
_Avoid_: Formal assets

**Review Draft**:
The editable human-review view of merge results before all uncertainties have been resolved.

**Approved Asset Queue**:
The reviewed and sealed asset identities, names, categories, appearances, and source relationships. It does not yet contain production notes and is not the current formal asset catalog.
_Avoid_: Current formal assets, final assets

**Current Formal Assets**:
The sole current asset catalog after every approved internal asset has received non-empty production notes. A validated external Excel import may also establish this catalog because its production notes are required at import time.
_Avoid_: Approved asset queue, merge result

**Final Excel**:
The human-readable workbook generated from Current Formal Assets. It is the terminal deliverable of the screenplay asset pipeline.

## Workflow

Each UI stage is independently executable and consumes only the preceding durable artifact:

1. **剧本切分** normalizes the screenplay and materializes one structured JSON document per episode.
2. **分析与消解** runs concurrent per-episode candidate extraction and block-by-block cross-episode merging.
3. **人工审核** edits the merge result and seals the Approved Asset Queue; it does not publish Current Formal Assets.
4. **世界观总览** reads the sealed Approved Asset Queue and the complete normalized screenplay, and only publishes the world overview.
5. **资产设定** generates non-empty production notes and then atomically publishes Current Formal Assets.
6. **Excel 制表** reads only Current Formal Assets and produces the terminal workbook.
7. **资产出图** is a downstream user-configured workflow outside the screenplay-to-Excel pipeline.
