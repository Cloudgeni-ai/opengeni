# @opengeni/artifact-kernel-wasm-document

## 6.61.1

## 6.61.0

## 6.60.0

## 6.59.1

## 6.59.0

## 6.58.0

## 6.57.0

## 6.56.1

## 6.56.0

## 6.55.1

## 6.55.0

## 6.54.0

## 6.53.1

## 6.53.0

## 6.52.0

## 6.51.1

## 6.51.0

## 6.50.0

## 6.49.0

## 6.48.0

## 6.47.0

## 6.46.1

## 6.46.0

## 6.45.1

## 6.45.0

## 6.44.0

## 6.43.0

## 6.42.1

## 6.42.0

## 6.41.0

## 6.40.0

## 6.39.0

## 6.38.0

## 6.37.3

## 6.37.2

## 6.37.1

## 6.37.0

## 6.36.0

## 6.35.0

## 6.34.0

## 6.33.0

## 6.32.0

## 6.31.1

## 6.31.0

## 6.30.1

## 6.30.0

## 6.29.2

## 6.29.1

### Patch Changes

- c6c1d63: Documents on pages whose text width is not a whole number of points, such as A4 with 1 inch or 2 cm margins, can now hold a table exactly as wide as the text area, and such DOCX files import again. The width checks compared against a floating-point usable width (595.3 - 72 - 72 = 451.29999999999995), so a full-width 9026-twip table (451.3pt) was rejected, and DOCX export rounded each grid column up independently, so a default three-column A4 table was written 1 twip wider than the page. Width checks now allow the same 0.01pt slack as the column-sum check, and export trims any rounding excess so the grid never exceeds the serialized text width.

## 6.29.0

## 6.28.0

## 6.27.1

## 6.27.0

## 6.26.0

## 6.25.0

## 6.24.1

## 6.24.0

## 6.23.0

## 6.22.0

## 6.21.0

## 6.20.1

## 6.20.0

## 6.19.0

## 6.18.0

## 6.17.0

## 6.16.0

## 6.15.0

## 6.14.0

## 6.13.0

## 6.12.0

## 6.11.0

## 6.10.0

## 6.9.0

## 6.8.0

## 6.7.0

## 6.6.0

## 6.5.1

## 6.4.0

## 6.3.1

## 6.2.1

## 6.1.1

## 6.0.2

## 5.5.1

## 5.4.2

## 5.3.1

## 5.2.1

## 5.1.2

## 5.0.2

## 4.8.0

## 4.7.2

## 4.7.1

## 4.7.0

## 4.6.1

## 4.5.0

## 4.4.1

## 4.3.1

## 4.2.0

## 4.1.3

## 4.1.1

## 4.0.4

## 3.4.0

## 3.3.0

## 3.2.2

## 3.1.2

## 3.0.0

## 2.0.1

## 2.0.0

### Patch Changes

- c13d080: Add canonical sparse row-height and column-width set/reset commands with live
  spreadsheet projections and immediate, frame-coalesced drag and keyboard
  resizing. Preserve existing dimension-free artifacts and shared artifact
  authority, collaboration, and history.

  Preserve sparse dimensions through native workbook reconciliation and verified
  XLSX materialization, including empty-sheet geometry. Refresh all modality
  kernel distributions together to retain their shared build identity.

  Keep spreadsheet input responsive during delayed saves, retain pending cell
  drafts when refocused, surface independent failures without unsafe overlapping
  retries, and show server sync state separately from local command acceptance.

  Center resize targets on header borders and retain valid covered cells while
  viewport queries change. Show submitted cell input immediately without inventing
  formula results. Support canonical worksheet renaming by double-click or F2,
  with validated Enter/Save, Escape/Cancel, and readable pending/failure feedback.

- 906d3c2: Preserve the exact scheduler authority label and immutable curated Skill artifacts during the branding refresh so scheduled dispatch and pinned library discovery remain compatible.

  Refresh the canonical browser artifact kernels to match the branding-updated Rust source identity.

## 1.4.4

## 1.4.3

## 1.4.2

## 1.4.1

## 1.4.0

## 1.3.0

## 1.2.0

## 1.1.0

## 1.0.2

## 1.0.0

### Major Changes

- Reset package versioning: every published `@opengeni/*` package now releases together at one shared version, starting at 1.0.0. Install all `@opengeni` packages at the same version. Earlier versions are retired.

## 0.3.39

## 0.3.38

## 0.3.37

## 0.3.36

## 0.3.35

## 0.3.34

## 0.3.33

## 0.3.32

## 0.3.31

## 0.3.30

## 0.3.29

## 0.3.28

## 0.3.27

## 0.3.26

## 0.3.25

## 0.3.24

## 0.3.23

## 0.3.22

## 0.3.21

## 0.3.20

## 0.3.19

## 0.3.18

## 0.3.17

## 0.3.16

## 0.3.15

## 0.3.14

## 0.3.13

## 0.3.12

## 0.3.11

## 0.3.10

## 0.3.9

## 0.3.8

## 0.3.7

## 0.3.6

## 0.3.5

## 0.3.4

## 0.3.3

## 0.3.2

## 0.3.1

## 0.3.0

## 0.2.13

## 0.2.12

## 0.2.11

## 0.2.10

## 0.2.9

## 0.2.8

## 0.2.7

## 0.2.6

## 0.2.5

## 0.2.4

## 0.2.3

## 0.2.2

## 0.2.1

## 0.2.0

## 0.1.1

## 0.1.0

### Minor Changes

- d1189ba: Add the OpenGeni-owned document, spreadsheet, and presentation authoring engine,
  its durable API/domain/live-sync surfaces, first-party React workbench, and
  editable-artifact client SDK. Publish independently lazy, identity-pinned browser
  WASM runtimes for each editor modality.
