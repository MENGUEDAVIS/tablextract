# Output and scoring spec

## What the library returns per table

```json
{
  "kind": "data",
  "orientation": "columns",
  "caption": "Results by state",
  "columns": [["State"], ["Biden/Harris", "Votes"], ["Biden/Harris", "%"]],
  "records": [
    { "path": [], "cells": { "State": "Alabama", "Biden/Harris > Votes": "849,624", "Biden/Harris > %": "36.57%" } },
    { "path": ["Net sales"], "cells": { "": "Products", "2024": "$294,866" }, "total": false }
  ],
  "notes": ["(1) Includes ..."]
}
```

- Column keys are the full header path joined with `" > "`. Duplicate header text from a colspan is collapsed (`Biden/Harris > Biden/Harris > Votes` is `Biden/Harris > Votes`).
- `path` holds the section rows (and parent rows) the record sits under, outermost first.
- `total: true` marks subtotal and total rows. They stay in `records`.
- Notes, units lines and footnotes go into `notes`, never into `records`.
- Currency symbols, `%` and closing parentheses that sit in their own HTML cell are merged into the value: `$` + `294,866` becomes `$294,866`, and `(565` + `)` becomes `(565)`.
- Values are cell text exactly as shown. No number parsing in the scored output.
- Layout tables return `{ "kind": "layout" }` and nothing else.

## Canonical form for scoring (every tool is converted to this)

```json
{ "id": "wiki-000123", "tool": "pandas", "records": [[{ "path": ["Biden/Harris", "Votes"], "value": "849,624" }, ...], ...], "error": null }
```

- One inner list per record, with one `{path, value}` per non-empty value. `path` is the column header path split into its levels.
- Section path and row labels are ordinary entries: the section becomes `{ "path": ["_section"], "value": "Net sales" }`, and stub cells keep their own column path.
- Each tool's converter splits keys on that tool's separator (`_` for tabulate-html, `" - "` for html-table-rescuer, tuple levels for pandas MultiIndex, and so on) and drops pandas `Unnamed: N_level_M` placeholders.
- If a tool crashes or times out (10s per table), write `records: []` and the error message. A crash scores 0 on that table.

## Metric (implemented in `src/eval/score.ts`, not by converters)

- A gold value counts as found when some predicted record contains that value under a matching column path **and** that same record contains the gold record's row labels (stub values and section names) anywhere among its values.
- Strings are compared after NFKC, lowercasing, whitespace collapsing, and treating unicode minus and hyphen as the same. Column paths match on token overlap, so `Biden/Harris Votes` matches `["Biden/Harris", "Votes"]`.
- Reported per tool: cell precision, recall and F1; table exact-match rate (F1 = 1); crash rate; median and p95 latency.
- **Deviation: rows-orientation tables are scored in both readings.** A table in `rows` orientation (gold, or a
  prediction that says so) is also scored transposed: one record per attribute, holding the attribute name as a row
  label and one value per column under that column's header path. The better of the two readings counts. This is
  applied by the scorer to every tool in the same way (a key-value table read as ordinary rows by pandas scores the
  same as one read as a single record), so no tool is penalised for picking the other, equally faithful layout.
- Rows the gold labellers (or the jury) disagreed on are not scored: their values are kept out of recall, and predicted
  values that match them are left out of precision. Their cells are never gold values, section names or row labels
  (not even through a rowspan); a disagreed row inside the top header block may only serve as header context for
  column paths.
- Everything is reported per category and on the three suites separately: our test set, the HiTab test split, and the html-table-rescuer benchmark.
