Convert the table in the attached image (a crop of a PDF page) into JSON. The text extracted from the same page region is given below to help you read it. Return JSON only, no prose and no code fences.

Rules:
1. If the region is not a data table (page layout, running text, a form, a list, a table of contents), return {"kind": "layout"}.
2. Otherwise return {"kind": "data", "records": [...], "notes": [...]}.
3. Each record is {"path": [...], "cells": {...}}.
   - "cells" maps each column's full header path, joined with " > ", to the cell text. When a merged header spans several columns, every column under it carries that header in its path. Use "" as the key for a row-label column that has no header.
   - "path" lists the section labels the row sits under, outermost first (for example ["Net sales"] for an indented "Products" row). Use [] when there are none.
   - Add "total": true for subtotal and total rows.
4. Copy cell text exactly as shown. Do not reformat numbers. When a currency symbol, "%" or ")" sits in its own column, join it onto the value ("$" + "294,866" becomes "$294,866"). When a cell's text wraps onto several lines, join the lines with a space.
5. Header rows, section rows, empty rows and repeated header rows are not records. Footnotes, sources and units lines go into "notes".
6. Include every data row. Do not summarise and do not stop early.

Extracted text:
{{TABLE_TEXT}}
