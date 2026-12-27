# Contributing to Tablextract

Thanks for helping improve Tablextract. Bug reports, reduced test cases, documentation fixes, and focused pull requests are welcome.

## Before opening an issue

Search existing issues first. Do not include credentials, private documents, personal data, or sensitive PDFs. For security problems, follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

A useful bug report includes the package version, Node.js version, operating system, a minimal sanitized HTML or PDF fixture, the command or API call, expected output, and actual output.

## Development

Source development uses Node.js 24 or newer. From a clone:

```sh
npm ci
npm run build
npm test
```

Run `npm run test:package` when changing the package contents or public entry points. Run `npm run test:coverage` when practical for source changes. The test command applies the repository's pinned PDF.js patch; do not update that patch or `pdfjs-dist` as an incidental dependency change.

Do not commit build output, downloaded datasets, benchmark inputs, or credentials. The benchmark corpus is not included in this repository.

## Pull requests

- Keep each pull request focused and explain the problem and change.
- Add or update a test when behavior changes.
- Include commands you ran and their results.
- For extraction regressions, use the smallest sanitized fixture you can share.
- Do not submit generated `dist/` output.

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE).
