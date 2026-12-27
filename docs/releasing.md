# Releasing Tablextract

`main` can publish `@context-dot-dev/tablextract` through `.github/workflows/publish.yml`. The source repository remains private.

The release candidate builds the current source, then compares the built JavaScript, declarations, model, and runtime manifest fields with the latest npm package. A lockfile or workflow-only edit does not publish when those runtime contents are unchanged. A higher stable version in `package.json` is honored even when runtime output is unchanged. Otherwise, a changed runtime is assigned the next patch version only in the CI workspace, with no version-bump commit.

The workflow runs the existing Node 22 and Node 24 CI, tests a packed consumer, and serializes candidates. It checks the npm CLI version before publishing through the GitHub `npm` environment using trusted publishing. No npm token is stored. Retries compare against npm before publishing and cannot downgrade a release.

Use **Run workflow** only for a dry run. It builds the simulated candidate, tests it, and performs `npm publish --dry-run`; it never publishes. Releases can reach `main` by merge or authorized direct push. Do not manually run `npm publish`.
