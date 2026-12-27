# Open-source launch checklist

Use this checklist before changing repository visibility. It does not automate a public-source transition.

## Material and provenance

- [ ] Confirm attribution and redistribution permission for the tracked PDF fixtures `test/fixtures/pdf/datasheet-text-gap.pdf`, `test/fixtures/pdf/gutter-split-table.pdf`, `test/fixtures/pdf/timetable-drawn.pdf`, and `test/fixtures/pdf/fintabnet-wrapped-labels.pdf`. Record source details only when evidenced.
- [ ] Confirm attribution and redistribution permission for `docs/assets/tablextract.gif`. Its demonstrated Berkeley Lab source is [*Rate Designs for Large Loads*, Table 4, page 3](https://eta-publications.lbl.gov/sites/default/files/2026-08/rate_designs_large_loads_2026.08.10.pdf).
- [ ] Confirm the provenance, license/rights, reproducibility record, and published SHA-256 for `models/cursed.bin`.
- [ ] Review all other tracked assets and fixture PDFs for private, sensitive, or third-party material before a public flip.

## GitHub and contribution controls

- [ ] After the repository is public, enable GitHub private vulnerability reporting. The configuration endpoint is unavailable while the repository is private.
- [ ] After the repository is public, review and set `all_external_contributors` fork approval as appropriate. That endpoint is unavailable while the repository is private.
- [ ] After public launch, verify Greptile's repository access and behavior before making it a required check.
- [ ] Enable GitHub's free secret scanning and push protection after the repository is public.
- [ ] Keep pull-request workflows free of secrets; do not expose credentials to untrusted fork code.

## Release and final checks

- [ ] Follow [the release guide](releasing.md) for package publication and release verification.
- [ ] Re-run the test and package checks from [CONTRIBUTING.md](../CONTRIBUTING.md).
- [ ] Confirm issue templates, security reporting, code owners, branch rules, and dependency-update policy match the intended maintainer workflow.
