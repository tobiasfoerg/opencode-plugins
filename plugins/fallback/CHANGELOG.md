# Fallback changelog

## Unreleased

## 0.1.0

### Added

- Configure ordered fallback chains for agents, providers and model patterns, including exact variants.
- Retry eligible provider failures on approved backups and recover after cooldowns or provider resets.
- Review changes in Rune, the terminal or session forms. Use `/fallback init` to get started and `/fallback show` to inspect saved rules.
- Inspect session failures and cooldowns, disable individual rules and reset a session’s route.

### Before enabling backups

Settings apply across projects on the same OpenCode server. Each approved backup provider can receive conversation context and charge for usage.
