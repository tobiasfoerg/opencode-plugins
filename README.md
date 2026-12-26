# OpenCode plugins

[![CI](https://github.com/tobiasfoerg/opencode-plugins/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/tobiasfoerg/opencode-plugins/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/tobiasfoerg/opencode-plugins)](https://github.com/tobiasfoerg/opencode-plugins/releases/latest)

Plugins for [OpenCode V2](https://opencode.ai/docs/). Each plugin has its own installation guide, changelog and release tags.

| Plugin                        | What it does                                                                                       | Links                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [Fallback](plugins/fallback/) | Retries failed requests on approved backup models and restores the preferred model after cooldown. | [Install](plugins/fallback/README.md#install) · [Changelog](plugins/fallback/CHANGELOG.md) |
| [Inbox](plugins/inbox/)       | Reviews authorized conversation replies and curated project highlights in a single-owner inbox.    | [Install](plugins/inbox/README.md#install) · [Changelog](plugins/inbox/CHANGELOG.md)       |

Use [Issues](https://github.com/tobiasfoerg/opencode-plugins/issues) for bugs and suggestions. Pull requests are by invitation. Report security issues [privately](SECURITY.md).

[Releases](https://github.com/tobiasfoerg/opencode-plugins/releases) · [Maintainer guide](RELEASING.md) · [MIT license](LICENSE)

## Development

Install [Vite+](https://viteplus.dev/guide/) and run `vp install` at the repository root.

| Command                                   | Scope                                                                              |
| ----------------------------------------- | ---------------------------------------------------------------------------------- |
| `vp run verify`                           | Check the workspace, run tests and verify release archives                         |
| `vp run coverage`                         | Unit test coverage in the terminal, `coverage/index.html` and `coverage/lcov.info` |
| `pnpm --filter opencode-fallback test`    | Fallback unit tests                                                                |
| `pnpm --filter opencode-fallback verify`  | Verify Fallback and its package                                                    |
| `pnpm --filter opencode-fallback package` | Build a local archive in `dist/`                                                   |

### Commits and pull requests

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) for commit messages and PR titles. The Vite+ `commit-msg` hook runs [commitlint](https://commitlint.js.org/) with `@commitlint/config-conventional`. CI checks the PR title with the same configuration. GitHub uses that title as the default squash commit subject.

Use `type: description` or `type(scope): description`. Prefer the plugin slug as the scope for plugin changes. Keep the header within 100 characters and omit the final period. Add `!` before the colon for a breaking change and explain the migration in the body.

Allowed types: `build`, `chore`, `ci`, `docs`, `feat`, `fix`, `perf`, `refactor`, `revert`, `style`, `test`.

[Release Please](RELEASING.md#release-pull-requests) groups changes by plugin directory on `main`. Keep the reviewed Conventional Commit title when squashing. A release PR proposes a version and changelog for one plugin. Publishing still requires a separately approved tag.

```text
fix(fallback): preserve manual model selections
feat(sample-clock)!: change the timezone format
docs: explain how to add a plugin
```

### Add a plugin

Run `vp create plugin` from the workspace root. Choose `plugins/` as the parent, enter a lowercase kebab-case name (up to 64 characters), and select the features you need. Skip workspace dependencies to keep plugins independent.

For a server-only plugin or a fully equipped example, respectively:

```sh
vp create plugin --no-interactive -- --name sample-clock
vp create plugin --no-interactive -- --name sample-dashboard --tui --gui --tools --rpc --tear
pnpm --filter opencode-sample-clock verify
```

Every plugin starts with a server, a unit test, shared TypeScript settings, release scripts and documentation. Combine any of these flags after `--`:

| Flag      | Adds                                                          |
| --------- | ------------------------------------------------------------- |
| `--tui`   | A terminal command that shows a status toast                  |
| `--gui`   | A Rune window command, manifest and GUI TypeScript settings   |
| `--tools` | A read-only native status tool                                |
| `--rpc`   | A typed status method and public RPC contract                 |
| `--tear`  | A generated-input test for server setup that runs with Vitest |

Passing `--name` skips the feature questions. Vite+ installs dependencies and formats the new package. The [local generator](generators/plugin/) refuses existing directories and does not support `--transition`. Follow the [plugin layout](plugins/AGENTS.md), update the plugin’s README and changelog, and add it to the table above. Commit the updated workspace lockfile with the plugin. [Register it for release PRs](RELEASING.md#register-a-plugin) after its first publication.
