# Fallback changelog

## Unreleased

## [0.5.0](https://github.com/tobiasfoerg/opencode-plugins/compare/fallback-v0.4.0...fallback-v0.5.0) (2026-12-26)


### Features

* **fallback:** add catch-all routing, durable notices, and override controls ([59faf85](https://github.com/tobiasfoerg/opencode-plugins/commit/59faf8507d974bf4231b1d947dd5e298e19e4760))
* **fallback:** explain routing and skip providers on confirmed billing exhaustion ([fdd7fe9](https://github.com/tobiasfoerg/opencode-plugins/commit/fdd7fe9ca151b6e8ab63967c34597134ea246d5f))
* **fallback:** report model usage and verified recoveries ([4b0d786](https://github.com/tobiasfoerg/opencode-plugins/commit/4b0d7865b9b8651a137e111abb005849bf01bdfe))

## [0.4.0](https://github.com/tobiasfoerg/opencode-plugins/compare/fallback-v0.3.0...fallback-v0.4.0) (2026-12-26)

- Run `/fallback explain` to see which rule applies, where it came from, which models are eligible and what the next prompt will use. This read-only command respects manual selections, reports stale snapshots as unavailable and makes no model requests.
- On confirmed credit or account billing exhaustion, skip that provider across models and variants. Only backups you configured can receive the conversation and incur charges. The session keeps the skip until `/fallback reset`, a manual model change or removal from the active chain.
- Keep resettable limits on timed cooldowns. Authentication failures, ambiguous HTTP 401, 402 or 403 responses, `provider.quota` alone, policy blocks, content filters and cancellations stop retries without switching providers or recording a skip.
- Distinguish skipped models from attempted models in status. Failure notices now link to `/fallback explain` for the session or `/fallback show` for server rules.

## [0.3.0](https://github.com/tobiasfoerg/opencode-plugins/compare/fallback-v0.2.0...fallback-v0.3.0) (2026-12-24)

- Make `*/*` a global last-resort backup tier: after active agent, provider and specific-pattern chains, Fallback appends unique expanded `*/*` backups in order (up to 16 entries), suppresses the tier when a base rule is disabled, and warns when a chain exceeds OpenCode's retry limit.
- Add durable in-session notices for verified fallback success and blocked or exhausted routing, including sanitized parent alerts for verified same-scope non-fork child sessions, terminal-only delivery, stable deduplication, and shared content-policy notices.
- Stop retries on provider content filters without switching models or adding cooldowns, show a fixed notice in the affected session and its verified parent, and count **Blocked** separately in Reports.
- Track attempted models per user turn across retries and provider changes, reset only on a new prompt, preserve the persisted routing origin, and report fixed human-readable ChatGPT, OpenCode Go, quota and credit failure reasons.
- Show where routing and Reports settings come from and let you reset individual or all overrides. Unedited settings follow plugin options while existing routing snapshots and Reports opt-outs are preserved.

## [0.2.0](https://github.com/tobiasfoerg/opencode-plugins/compare/fallback-v0.1.0...fallback-v0.2.0) (2026-12-23)

- Open **Fallback: Reports** in Rune or run `/fallback report` to see model and agent usage, retry outcomes and recovery times. The `fallback_report` tool shares session totals with the model.
- **Privacy change:** local report collection starts by default in each project directory and workspace unless previously disabled. Turn it off or clear history in **Fallback: Reports**. The server keeps up to 2,048 observations for 30 days by default, including model and agent names, usage and outcomes. Reports do not record prompts, replies, credentials or raw provider errors. There is no backfill or external telemetry.
- Rune requests `workspace-write` for user-initiated CSV and JSON exports through Save As. Exported reports include model and agent names.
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
