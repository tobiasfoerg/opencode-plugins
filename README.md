# OpenCode plugins

[![CI](https://github.com/tobiasfoerg/opencode-plugins/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/tobiasfoerg/opencode-plugins/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/tobiasfoerg/opencode-plugins)](https://github.com/tobiasfoerg/opencode-plugins/releases/latest)

Plugins for [OpenCode V2](https://opencode.ai/docs/). Each plugin has its own installation guide, changelog and release tags.

| Plugin                        | What it does                                                                                       | Links                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [Fallback](plugins/fallback/) | Retries failed requests on approved backup models and restores the preferred model after cooldown. | [Install](plugins/fallback/README.md#install) · [Changelog](plugins/fallback/CHANGELOG.md) |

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

### Add a plugin

```sh
vp run create-plugin sample-clock
vp install
pnpm --filter opencode-sample-clock verify
```

Replace `sample-clock` with a unique lowercase name. The generator creates a server entry point, implementation, test, package metadata and documentation. Follow the [plugin layout](plugins/AGENTS.md), update the plugin’s README and changelog, and add it to the table above. Commit the updated workspace lockfile with the plugin.
