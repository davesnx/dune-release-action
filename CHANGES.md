# Changelog

## Unreleased

- Boolean inputs accept `true`, `True`, `TRUE`, `false`, `False` and `FALSE`. An empty value means the default and any other text fails the run [@davesnx](https://github.com/davesnx)
- Use `<user>/<repository name of the opam-repository input>` as the fork for the opam PR, `<user>/opam-repository` by default [@davesnx](https://github.com/davesnx)
- Remove the hidden `opam-repo-local` input [@davesnx](https://github.com/davesnx)
- Remove the release tracking commit, which never ran on a tag checkout [@davesnx](https://github.com/davesnx)
- Set the git identity and the token through `GIT_CONFIG_*` environment variables for the publish steps only, and no longer run `git config --global` [@davesnx](https://github.com/davesnx)
- Match a changelog heading `## 1.0.0` with tag `1.0` during extraction too, as validation already did [@davesnx](https://github.com/davesnx)
- Clone opam-repository only when submitting to opam, into a new temporary directory, so a dry run no longer clones it and a rerun on the same runner no longer fails [@davesnx](https://github.com/davesnx)
- Run the lint action on Node.js 24 instead of Node.js 20 [@davesnx](https://github.com/davesnx)

## v0.8.0

- Fix command injection through the tag name: commands now run without a shell, so tag names, branch names, changelog paths and messages reach `git` and `dune-release` as plain arguments [@davesnx](https://github.com/davesnx)
- Reject tags that are not valid opam versions (only letters, digits, `.`, `_`, `+` and `-`, starting with a letter or digit) before any command runs [@davesnx](https://github.com/davesnx)

## v0.7.0

- Fix `github-token` leaking into logs and error messages: the token is now registered with `core.setSecret`, passed to git through `GIT_CONFIG_*` environment variables instead of `git config --global` command lines, and redacted from failed-command output. The token is no longer written to `~/.gitconfig`; git 2.31 or newer is required [@davesnx](https://github.com/davesnx)
- The token now applies to all `https://github.com/` git URLs, not only `git@github.com:` ones, because both `insteadOf` rewrites are active [@davesnx](https://github.com/davesnx)
- Delete `~/.config/dune/github.token` after the run, on success and on failure [@davesnx](https://github.com/davesnx)
- Report the original error when a release fails, not only "tag has been deleted", and stop hiding directory creation errors when cloning opam-repository [#19](https://github.com/davesnx/dune-release-action/pull/19) [@davesnx](https://github.com/davesnx)

## v0.6.0

- Run `dune-release` directly when it's on PATH, falling back to `dune tools exec` when `dune.lock` is present and then to `opam exec`, which is now the only case where `opam` is required [#7](https://github.com/davesnx/dune-release-action/issues/7) [@davesnx](https://github.com/davesnx)

## v0.5.0

- Add `draft` input to create the GitHub release as a draft, skipping the opam-repository PR, so the tarball can be inspected before publishing [#4](https://github.com/davesnx/dune-release-action/issues/4) [@davesnx](https://github.com/davesnx)

## v0.4.0

- Add `pr-preamble-message` input to prepend custom text to the opam-repository PR description [@davesnx](https://github.com/davesnx)
- Fix `publish-message` input: it was passed to `dune-release publish` as the unrecognized `--msg` flag, now uses `--message` with proper shell quoting [@davesnx](https://github.com/davesnx)

## v0.3.0

- Upgrade action runtime from Node.js 20 to Node.js 24 [@davesnx](https://github.com/davesnx)
- Update `@types/node` to v24 [@davesnx](https://github.com/davesnx)
- Bump CI workflows to `actions/checkout@v6` and Node.js 24 [@davesnx](https://github.com/davesnx)
- Add `dune-release-action/lint` as a package-only lint action for branch and pull request workflows [@davesnx](https://github.com/davesnx)
- Reuse the shared release runtime for both release and lint entrypoints, with dedicated tests and docs for the new `/lint` action [@davesnx](https://github.com/davesnx)
## v0.2.14

- Fix "Resource not accessible by integration" error by falling back to repository owner when GITHUB_TOKEN lacks user scope [@davesnx](https://github.com/davesnx)

## v0.2.13

- Don't run the validation when changelog isn't set

## v0.2.12

- Add logging in auth

## v0.2.11

- Make changelog optional - release succeeds even if changelog file is missing [@davesnx](https://github.com/davesnx)

## v0.2.10

- Use effective user from token [#2](https://github.com/davesnx/dune-release-action/pull/2) [@andreypopp](https://github.com/andreypopp)

## v0.2.9

- Clone upstream opam-repository instead of fork (simpler, always latest) [@davesnx](https://github.com/davesnx)
- Support flexible changelog formats: `#`/`##`/`###` headers, two-segment versions (`0.11`), date-based versions [@davesnx](https://github.com/davesnx)

## v0.2.6

- Add `dry-run` mode for validating setup without publishing [@davesnx](https://github.com/davesnx)
- Add `github-release-url` and `opam-pr-url` outputs [@davesnx](https://github.com/davesnx)
- Make `ReleaseManager` testable via dependency injection [@davesnx](https://github.com/davesnx)

## v0.2.5

- Support `packages` as YAML list or JSON array format [@davesnx](https://github.com/davesnx)

## v0.2.4

- Add `opam-repository` option to target custom opam repositories (default: `ocaml/opam-repository`) [@davesnx](https://github.com/davesnx)
- Add `build-dir` option to specify custom build directory for dune-release [@davesnx](https://github.com/davesnx)
- Add `publish-message` option for custom GitHub release messages [@davesnx](https://github.com/davesnx)

## v0.2.3

- Add `include-submodules` option to include git submodules in the distribution tarball [@davesnx](https://github.com/davesnx)
- Push GUIDE.md [@davesnx](https://github.com/davesnx)([fc734f3](https://github.com/davesnx/dune-release-action/commit/fc734f3496201d49682c4670272af11f66b7004e))

## v0.2.2 (2025-11-12)

- Ensure opam-repository exists [@davesnx](https://github.com/davenx)

## v0.2.1 (2025-11-12)

- Ensure http and git urls work [@davesnx](https://github.com/davenx)

## v0.2.0 (2025-11-12)

- Support packages with multiple packages [@davesnx](https://github.com/davenx)
- Publish with p [@davesnx](https://github.com/davenx)
- Fix build and package [@davesnx](https://github.com/davenx)
- Push dist into repo [@davesnx](https://github.com/davenx)
- Skip build on distrib [@davesnx](https://github.com/davenx)

## v0.1.0 (2025-10-14)

- Push dist [@davesnx](https://github.com/davenx)
- Extract action from html_of_jsx [@davesnx](https://github.com/davenx)
