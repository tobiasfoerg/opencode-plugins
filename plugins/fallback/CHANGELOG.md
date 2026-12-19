# Fallback changelog

## Unreleased

- Speed up suggestion generation, model matching and editor updates on large catalogs.
- Share concurrent model lookups, skip unused catalogs when no rules or pins exist, and keep prompts and settings reads ordered across projects.
- Return the revision and rules committed by each save even if another editor saves immediately afterward.
- Filter and page agent or model lists with `fallback_settings`, skip suggestions, and request compact save responses.
- Reject a settings save that waits five seconds for an earlier operation, without applying it later.

## 0.1.0

### Added

- Configure ordered fallback chains for agents, providers and model patterns, including exact variants.
- Retry eligible provider failures on approved backups and recover after cooldowns or provider resets.
- Review changes in Rune, the terminal or session forms. Use `/fallback init` to get started and `/fallback show` to inspect saved rules.
- Inspect session failures and cooldowns, disable individual rules and reset a session’s route.

### Before enabling backups

Settings apply across projects on the same OpenCode server. Each approved backup provider can receive conversation context and charge for usage.
