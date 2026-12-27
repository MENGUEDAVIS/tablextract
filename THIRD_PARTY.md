# Third-party material and review notes

The [MIT License](LICENSE) covers Tablextract's own source code. Third-party software and data retain their own licenses and terms.

## Package dependencies

The published package has an optional peer dependency on [`pdfjs-dist`](https://www.npmjs.com/package/pdfjs-dist), pinned to version `5.4.296`. Its license and notices are supplied by that package. Development dependencies are recorded in `package-lock.json`; their license notices are not reproduced here.

## Repository assets

- `models/cursed.bin` is the project model artifact included in the npm package. Its provenance and SHA-256 are documented in the README.
- `docs/assets/tablextract.png` is project artwork.
- `docs/assets/tablextract.gif` is a project demonstration asset. Its Berkeley Lab table is from [*Rate Designs for Large Loads*, Table 4, page 3](https://eta-publications.lbl.gov/sites/default/files/2026-08/rate_designs_large_loads_2026.08.10.pdf). Confirm permission and any required attribution before a public-source transition; see the [launch checklist](docs/open-source.md).

## Datasets and benchmarks

The `pipeline/` scripts can download or process third-party datasets and may call external services when explicitly configured. Dataset corpora, vendor responses, and benchmark raw data are not included in this repository. Before publishing benchmark inputs or outputs, verify each upstream dataset's license, redistribution terms, and attribution requirements.

This file records known review points, not a grant of rights in third-party material.
