# OpenCode plugins

Plugins for [OpenCode V2](https://opencode.ai/docs/). Each plugin has its own installation guide, changelog and release tags.

Development uses [Vite+](https://viteplus.dev/guide/) and pnpm. Run `vp install`, `vp check` and `vp test` from the repository root. `vp check` verifies formatting, lint rules and types (tsrs). Run `vp fmt` to apply formatting.

| Plugin                        | What it does                                                                                       | Links                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [Fallback](plugins/fallback/) | Retries failed requests on approved backup models and restores the preferred model after cooldown. | [Install](plugins/fallback/README.md#install) · [Changelog](plugins/fallback/CHANGELOG.md) |

Use [Issues](https://github.com/tobiasfoerg/opencode-plugins/issues) for bugs and suggestions. Pull requests are by invitation. Report security issues [privately](SECURITY.md).

[Releases](https://github.com/tobiasfoerg/opencode-plugins/releases) · [Maintainer guide](RELEASING.md) · [MIT license](LICENSE)
