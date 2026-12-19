# OpenCode plugins

[![CI](https://github.com/tobiasfoerg/opencode-plugins/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/tobiasfoerg/opencode-plugins/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/tobiasfoerg/opencode-plugins)](https://github.com/tobiasfoerg/opencode-plugins/releases/latest)

Plugins for [OpenCode V2](https://opencode.ai/docs/). Each plugin has its own installation guide, changelog and release tags.

For development, install [Vite+](https://viteplus.dev/guide/) and run `vp install` followed by `vp run verify` from the repository root. This runs the same checks as CI.

| Plugin                        | What it does                                                                                       | Links                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [Fallback](plugins/fallback/) | Retries failed requests on approved backup models and restores the preferred model after cooldown. | [Install](plugins/fallback/README.md#install) · [Changelog](plugins/fallback/CHANGELOG.md) |

Use [Issues](https://github.com/tobiasfoerg/opencode-plugins/issues) for bugs and suggestions. Pull requests are by invitation. Report security issues [privately](SECURITY.md).

[Releases](https://github.com/tobiasfoerg/opencode-plugins/releases) · [Maintainer guide](RELEASING.md) · [MIT license](LICENSE)
