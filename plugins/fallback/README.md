# Fallback for OpenCode V2

[Install](#install) · [First setup](#first-setup) · [Commands](#use) · [Changelog](CHANGELOG.md)

Fallback lets you choose a preferred model and
ordered backups for each agent, subagent, or provider. If a provider hits a limit
or goes down, the server can retry the same turn on a configured backup. After
the cooldown, the next prompt tries the preferred model again.

Inspired by [Apoorv Darshan’s original Fallback Chains plugin](https://github.com/apoorvdarshan/opencode-extension/tree/2129032b3a0206d6b9af3e81df0720b1c6d87bce/plugins/fallback-chains).
Its provider chains and retry behavior informed this TypeScript implementation.
The [MIT license](LICENSE) includes the original notices for Apoorv Darshan and vimtor.

## Install

Tested with OpenCode V2 **2.6.4** and **2.6.7**. To install globally
from GitHub, run the command below. The `::path:` part selects
Fallback inside this repository.

```sh
opencode plugin add 'github:tobiasfoerg/opencode-plugins#fallback-v0.4.0::path:plugins/fallback'
```

Choose another tag from [Releases](https://github.com/tobiasfoerg/opencode-plugins/releases)
or use `main` to automatically follow development. To keep an exact revision, use a full
commit hash. See [OpenCode’s plugin guide](https://opencode.ai/docs/plugins).

For a single project, add the same entry to its `opencode.jsonc` instead.
Keep existing plugins and configure Fallback only once.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:tobiasfoerg/opencode-plugins#fallback-v0.4.0::path:plugins/fallback"],
}
```

OpenCode loads the server, terminal commands and Rune editor from this one
entry. Approve the GUI plugin in Rune when prompted. It requests `server-rpc`
to read and save settings and `workspace-write` for the report Save As dialog.
The plugin ships with no model assignments.
Run `/fallback show` to verify installation, then `/fallback init` to choose
backups. **Each provider you approve can receive conversation context and
charge for requests.** Saved settings apply across projects on that server.

### Update or remove

For a new release, replace the tag in your `plugins` entry with the desired
release tag. Remove the entry to uninstall. For a global CLI installation,
you can also run the following with the exact source you installed:

```sh
opencode plugin remove 'github:tobiasfoerg/opencode-plugins#fallback-v0.4.0::path:plugins/fallback'
```

### Install from an archive or local checkout

Download `fallback-v0.4.0.tar.gz` and its `.sha256` file from the same
release. Adjust both filenames for other versions.

```sh
shasum -a 256 -c fallback-v0.4.0.tar.gz.sha256
tar -xzf fallback-v0.4.0.tar.gz
```

Use the absolute path to the extracted `fallback` directory as the `plugins`
entry. For a Git checkout, use `/absolute/path/to/opencode-plugins/plugins/fallback`.

## First setup

Run **`/fallback init`** in a connected session or choose **Review suggested
chains** in Rune’s Fallback settings. The slash command uses server session
forms, including on mobile clients that support them.

1. Select one or more suggestions. Nothing is selected by default.
2. Review the exact models and variants, then choose **Save**. All selected
   rules are saved together. Cancelling leaves your settings unchanged.

Setup reads the current catalog and rules without calling any models. It keeps
each agent’s configured primary and variant, and prefers backups on another
provider. Within that group it looks first for a backup already used with the
same primary, then other saved backups, other agents’ primaries and finally
catalog entries. For a primary labeled `-free` or `:free`, suggestions are
limited to models with those labels. Copying backups uses the same filter.
Labels are not a price guarantee. You can explicitly pick a paid model in
the manual editor.

Suggestions skip hidden agents, existing rules (including disabled ones),
agents covered by a model pattern or provider default, and agents without a usable primary or backup.
For a primary agent using the server default, saving a suggestion records
the current default as an explicit model. Session selections are never used
to generate suggestions.

Choose **Customize instead** to set up an agent or provider manually.
If there are no suggestions, setup goes straight to the manual picker.
The native Rune and terminal palettes offer **Select multiple agents** for
batch selection. The cooldown is shared across rules and defaults to 600 seconds.

## Use

- **`/fallback report [today|7d|30d]`** posts a session summary without
  starting a model turn or asking for confirmation. The default is seven
  calendar days including today. Local collection is on by default.
- **`/fallback explain`** posts one read-only explanation of this session’s
  effective rule and its source, ordered chain with variants, and each entry’s eligibility:
  billing/account skip (no timer) versus timed cooldown, unavailable model or
  unsupported variant, disabled rule and retry-only exclusions. It shows the
  next-prompt recovery or blocked reason, keeps a manual selection ahead of
  the chain, and opens no form or model turn. This snapshot reads the latest
  saved server overrides and catalog without publishing them; if those lookups
  fail or change during the snapshot, it reports that routing is unavailable
  without leaking the underlying error. It cannot verify provider access,
  predict a future failure, or guarantee that the host has retries left.
- **`/fallback show`** posts one read-only notice with the global configuration:
  every configured agent, model pattern and provider default, including disabled
  rules, ordered models, variants and the shared cooldown. It opens no form
  and starts no model turn.
- **`/fallback`** opens the interactive menu, including **Explain current
  routing**. For session-specific routing, active cooldowns and last failure,
  use **Fallback: Show active chain** in the native palette or ask OpenCode to
  run `fallback_status`.
- **`/fallback edit build`** opens `build` directly. For an unconfigured
  agent with a known primary, choose a backup or copy backups from another
  agent. Otherwise choose a primary first.
- **`/fallback edit`** lists agents, model patterns, provider defaults and the shared cooldown.
  **Apply backups to multiple agents** copies an enabled agent’s backups to
  selected unconfigured agents, keeping their own primaries. Duplicates and
  unavailable entries are skipped. Review the new chains before saving.
  To edit a rule, select
  an entry to move, change or remove it, then choose **Review changes**.
  Use **Disable rule** to keep the chain and suspend automatic routing.
  A disabled rule suppresses lower-priority rules for the same source.
  Use **Enable rule** to resume, or remove the last entry and save to delete.
- **`/fallback reset`** clears timed cooldowns, billing/account skips and the last failure for this session’s active agent and
  restores its preferred model, including a manual choice. It sends no
  prompt. The provider can still refuse a request before its limit resets.

Rune and the terminal also retain native command palette actions. Choose
**Fallback: Edit chains** in Rune to open **Settings → Fallback** directly.

The editors and status reports flag unavailable models, unsupported variants
and entries beyond the retry limit. Diagnostics use the server's model catalog
and make no test requests to providers.

When a model fails over or recovers, Rune sends a notification and the
terminal shows a toast for the active session. Each includes the agent, old
and new models, and reason. Rune follows your system notification settings.

Fallback also writes concise durable synthetic messages into the session
itself. After an automatic fallback is verified successful, one message
states the previous and selected models with a fixed sanitized reason; the
parent is not notified for a successful intermediate switch. When routing is
blocked, exhausted, has no usable chain, or all candidates fail, one message
is posted in the affected session and one in its verified same-scope,
non-fork parent, naming the child session and an actionable next step.
Notifications are queued until the failed execution reaches its terminal
event, use `resume: false`, never contain raw provider responses or secrets,
and never ask a model to continue, retry or fall back. Manual model changes
and normal successful turns produce no notice. Inbox reply capture excludes
synthetic-origin turns, and plugin disposal stops pending delivery.

**Every listed provider may receive conversation context and charge for usage.**
Saved settings apply across projects using the plugin on that server. If
another client has saved changes since you opened the editor, reload before
saving again.

## Reports

Collection starts when the plugin loads, before you open Reports. New and
existing project directories without a saved choice default to on. A saved
opt-out persists across reloads. Open **Fallback: Reports** in Rune with a
session selected to pause or resume collection for its workspace and project
directory. Clearing history leaves collection and retention unchanged. The default
view covers only the selected session. Choose **Project** explicitly to include
other sessions and subagents in the same project directory on that server.
There is no server-wide view or transcript backfill.
In a named workspace, Reports requires the host to identify the session's
workspace. If that information is missing, Reports refuses access.

Choose today, seven days, thirty days or a custom date range. Presets use the
server's calendar. **Overview** shows coverage and execution outcomes.
**Models** groups observed steps by provider/model and variant alongside the
session selection observed at execution start, when available. **Agents**
separates child sessions from top-level work. **Fallbacks** groups decisions
by agent, source, destination and sanitized reason. CSV and JSON exports use
Rune's local Save As dialog (`workspace-write`) only when you request them.
Exports contain aggregate rows, including model and agent names.

- A hop is a plugin retry decision. Exhausted chains, native retries,
  non-plugin model selections and cooldown recoveries have separate counts.
  An execution with multiple decisions counts once in the recovery denominator.
- Verified recovery requires a scheduled retry, a matching successful backup
  step and a successful execution. Recovery time measures the interval from
  the first observed fallback decision to the completed backup step. Failed,
  interrupted, pending and unverified outcomes do not count as recovered.
- Steps count observed model starts. Usage sums reported input, output,
  reasoning and cache tokens and reported USD costs. Sample counts indicate
  partial data. Missing values and all-zero usage placeholders are unavailable.
  Title generation, compaction and other auxiliary calls are excluded.
  These figures are not a billing record.

Report history uses separate native plugin storage on the selected server.
It retains up to 2,048 observations per project directory for 30 days by
default (adjustable from 1 to 90 days). Pruning runs on access. Disable
collection to pause it or clear history independently of routing and cooldowns.
Observed session deletions remove that session's history. Coverage can be
incomplete across restarts, disabled periods, storage errors or eviction.
The plugin stores pseudonymous identifiers, times, model and agent identifiers,
usage and outcome metadata. It sends no analytics and stores no report copies
of prompts, replies, titles, paths, credentials or provider error text.
Clearing history does not remove exports or summaries you requested in the
session timeline. `/fallback report` puts totals in the notice description;
the model-facing text only says that a report was displayed.

The read-only `report` RPC accepts `sessionID`, optional `scope` (`session`
or `project`) and `range` (`today`, `7d`, `30d` or `custom`). Custom windows
take `from` inclusive and `to` exclusive in Unix milliseconds. `reportChange`
manages collection, retention and clearing separately.

## Ask OpenCode to change settings

For example: “Keep each OpenAI model as the primary. Use the models matching
`opencode/*-free` as backups and show me the order before saving.”

The plugin registers four native tools. No separate MCP server is needed.

| Tool                 | Purpose                                                                           |
| -------------------- | --------------------------------------------------------------------------------- |
| `fallback_status`    | Inspect the calling session’s selection, rule, last failure and cooldowns.        |
| `fallback_report`    | Share only session totals and coverage with the model; no breakdowns or IDs.      |
| `fallback_settings`  | Read saved rules, agents, available models and variants, and unsaved suggestions. |
| `fallback_configure` | Propose a batch of rule changes and an optional shared cooldown.                  |

`fallback_configure` opens a review form in the calling session. **Save**
applies the whole batch across projects on that server. Cancelling or
dismissing the form leaves settings unchanged. If another client saved in
the meantime, the proposal is rejected. Ask for a new preview.

For large catalogs, `fallback_settings` accepts a `catalog` object. For example,
`{"catalog":{"kind":"models","query":"openai/","limit":20},"includeSuggestions":false}`
filters model references case-insensitively and skips suggestion generation.
Choose `agents` to filter agent IDs instead. Set `limit` to 1–100 to page
the selected list. When `catalog.hasMore` is true, pass `catalog.nextOffset` as
the next request’s `catalog.offset` with the same filter. Without arguments
the tool returns the full settings and suggestions.

With `compact: true`, `fallback_configure` returns the saved revision, affected
rule names and any requested cooldown instead of repeating all saved rules.
The same confirmation applies. If a model switch holds up a save for five
seconds, Fallback rejects the save. Retry after the switch finishes.

`set` creates or replaces the full ordered list for a rule. Agent and provider
lists start with an exact primary. Model patterns contain backups only.
Destination globs expand before review. `enable`, `disable` and `delete` act
on existing rules by name. You can also keep using `/fallback` without
calling a model.

## Model patterns

For example, to keep each OpenAI model as the primary and choose backups
from the models whose names end in `free`:

1. Run **`/fallback edit openai/*`** or choose **New model pattern** in
   `/fallback edit` and enter `openai/*`.
2. Choose **Add backups by pattern**, enter `*/*free`, and select the models
   you want to allow. You can also add individual backups.
3. Check the order, adjust variants as needed, then **Review changes** and **Save**.

The **source** `openai/*` matches dynamically, including models and agents
added later. The source keeps its own variant. The **destinations** are a
snapshot: only selected exact model IDs are stored, initially sorted by ID.
New catalog entries never join the backup list automatically. Run **Add backups
by pattern** again to include new matches. You can also use this action when
adding backups to an agent or provider chain.

Patterns are case-sensitive. The first `/` separates provider and model.
`*` matches zero or more characters within either part, including slashes
inside a model ID. Use `openai/*-fast`, `*/deepseek*`, an exact ID like
`openai/gpt-6.3-astra`, or `*/*` for all models. Source patterns ignore
variants; choose variants on individual backups. A model never backs itself
up, even under a different variant. `*/*free` matches names, not prices.

The global catch-all pattern `*/*` is a last-resort tier, not only a rule
for sources with no other match. Specificity still chooses the base rule:
manual model/agent, then exact model, more-specific glob, provider default,
and finally `*/*` alone. The unique expanded `*/*` backup destinations are
then appended in their stored order after every active base chain. Stored
destinations stay explicit model references (no wildcards); use **Add
backups by pattern** with `*/*free` to snapshot the matching models. A model
already present in the base chain, or the source model itself, is not
appended again; the first occurrence keeps its exact variant and order. When
`*/*` is itself the only matching rule, its backups are used once, not
appended twice. A disabled base rule still suppresses routing and the
catch-all tier; disabling `*/*` only removes the appended last-resort tier.
The combined chain is capped at 16 entries, and diagnostics warn when the
OpenCode retry cap (ten retries after the initial attempt) is exceeded.

## Server configuration

OpenCode stores settings in the plugin’s `ctx.storage` under the key `config`.
Rune and the terminal use the same server RPC. No separate settings file is
needed.

For each named rule and the cooldown, an explicit server-wide edit wins over
the current location’s plugin `options`, followed by the built-in defaults
(no rules and a 600-second cooldown). Editing one setting leaves other
inherited values free to change. Removing a rule explicitly keeps it removed
even if options define it. Reset the override to inherit it again. The
settings UI shows the effective source and supports individual and combined
resets. A reset can reactivate routes and send context to other providers;
review the confirmation. The plugin leaves `opencode.jsonc` unchanged.

Older releases stored a complete server snapshot without recording which
rules were deleted. Fallback preserves that snapshot, including disabled and
missing rules, until you explicitly reset those choices. Reset all routing
overrides to follow current options everywhere.

Reports settings are separate and scoped to the project, directory and
workspace. Use `options.reports.enabled` and `options.reports.days` (1–90)
for defaults. The built-ins are on and 30 days. An existing opt-out stays
off. Resetting collection can resume recording, and a shorter retention
period can discard older facts. Clearing history does not reset preferences.
The example below uses fictional model IDs.

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-plugins/plugins/fallback",
      "options": {
        "agents": {
          "build": ["alpha/large#high", "beta/medium"],
          "explore": ["alpha/small", "alpha/medium"],
        },
        "providers": {
          "alpha": ["alpha/medium", "beta/small"],
        },
        "patterns": {
          "alpha/*-fast": ["beta/small#high", "gamma/large"],
        },
        "cooldownSeconds": 600,
        "disabled": { "agents": ["explore"], "providers": [] },
      },
    },
  ],
}
```

## Routing

1. A manual session model goes first. Rule priority is **agent → exact model →
   specific glob → provider default → `*/*`**. Among globs, more literal
   characters win, then fewer stars, then alphabetical order. Unpinned
   agent and provider chains start with their first available model.
   Pattern rules store backups only. After the chosen base chain, unique
   expanded `*/*` backup destinations are appended; a disabled base rule
   suppresses routing and the catch-all tier. Retries keep the original
   source rule and origin even when a backup matches another pattern.
2. Use 1–16 distinct `provider/model` or `provider/model#variant` entries per
   saved list; the combined base-plus-catch-all chain is capped at the same
   bound. Wildcards are valid only in source keys. A model can appear only
   once per chain, comparing its base model across variants. Unavailable
   models and variants are skipped. OpenCode 2.6.4 allows ten ordinary
   retries per request. Diagnostics warn above ten eligible entries because
   a manual selection outside the list can use the initial attempt.
3. The plugin handles temporary rate limits, resettable usage limits such as
   `provider.chatgpt-limit`, overload errors, ordinary 429 and 5xx responses
   with the existing retry and cooldown policy. Only positive, unambiguous hard
   billing failures are treated as billing skips: structured provider credit
   codes such as `insufficient_quota` or `CreditLimitExceeded` (or an exact
   fixed credit message) and structured account billing codes such as
   `billing_account_exhausted`,
   `account_billing_limit_exceeded` or `account_credits_exhausted`. An explicit reset time or typed transient
   rate limit wins over a conflicting credit hint and keeps ordinary cooldown
   behavior, including workspace budgets. Ambiguous failures—bare 401/403 or
   bare 402, `provider.quota` alone, ambiguous credit wording, authentication or
   policy/auth conflicts, content filters and cancellations—veto retries
   explicitly without switching models, adding a skip or adding a cooldown.
   On a positive hard billing failure, Fallback stops retrying that provider,
   does not add a timed cooldown, and immediately tries the next configured
   healthy model or provider, including an explicit OpenCode Go backup. That
   provider stays skipped until `/fallback reset`, a manual model change, or a
   rule change that removes it from the routed chain; editing unrelated rules
   does not clear the skip, and returning to it is never a blind retry loop.
   Add Go or other paid providers as explicit chain entries only when you
   consent to their usage or credits. A positive billing failure with no
   configured chain is reported once in that execution but is not persisted as
   a route skip. Fallback does not switch models for ordinary bad requests,
   context overflow or auxiliary calls such as summaries. When no eligible
   candidate remains, the retry stops cleanly and Fallback shows a fixed reason
   rather than a raw provider body. Status uses fixed, human-readable failure
   reasons including **Insufficient credits** or **Provider account unavailable**.
   Fallback reads the latest saved rule after looking up available models.
   If a switch is already underway, the save waits for it to finish. Disabling
   a rule stops retries on its automatic backup and preserves OpenCode’s
   retry policy for a manual selection. Fallback rechecks automatic backups
   at `model.request`, including the exact variant. If the selection is no
   longer allowed, the turn stops. A save cannot recall a request already sent.
   A `provider.content-filter` error stops retries even on HTTP 200. It
   causes no model switch or cooldown. Fallback posts one fixed notice per
   blocked execution in the session and, for a subagent, in its verified
   parent in the same project directory and workspace. Forks are excluded
   from forwarding. Notices never request a new turn. OpenCode can still
   wake a parent when a child finishes. Reports counts **Blocked** separately
   when collection is enabled. Disabling collection leaves notices on.
4. Cooldowns are independent by session and agent. Set `cooldownSeconds` to
   1–86400 (default 600). A longer `Retry-After` delay or OpenCode budget
   reset time takes priority, capped at 24 hours. A workspace-wide budget
   error cools down the entries from that provider in the active chain.
   A different provider is used only if explicitly listed.
5. On each new prompt, Fallback checks the current rule and tries the
   preferred model again once eligible. If no model is eligible, the prompt
   is blocked. OpenCode 2.6.4 returns a generic HTTP 500 for a rejected prompt;
   the active Rune or terminal session shows the reason separately. A new
   user prompt starts a fresh per-turn attempted set while keeping active
   cooldowns and the persisted source/provider origin. Retries and tool
   continuations do not reset the attempted set. Already attempted models,
   including the current model and any model whose cooldown elapsed mid-turn,
   are excluded so routing cannot bounce back to an earlier model. When no
   chain candidate remains, the retry stops cleanly and status shows the
   attempted models. Old persisted routes without attempted metadata are
   migrated from their recorded failures and bounded in storage.
   Use `fallback_status` to check the timers, wait for a reset,
   or choose a model manually. Changing the session model or variant takes
   precedence for the agent using it on the next prompt. Before switching,
   Fallback records the intended route and checks for a newer manual pin.
   If the switch displaces a manual choice, Fallback restores it. A failed
   route write or missing switch confirmation (one second) stops the retry.

## Development

See [Releasing](https://github.com/tobiasfoerg/opencode-plugins/blob/main/RELEASING.md)
for local packaging, CI checks and GitHub Releases.

Tested with OpenCode 2.6.4 and 2.6.7 and Rune contract 1.22. Use [Vite+](https://viteplus.dev/guide/)
and Node.js 26 from the repository root. The pnpm workspace pins the SDK,
OpenCode CLI and Bun for development.

```sh
vp install --frozen-lockfile
vp run verify
```

`vp run verify` runs the full CI suite, including a live test of the extracted release archive. For individual checks:

```sh
vp check --deny-warnings
vp test plugins/fallback
vp run test:tear
vp run test:fallback:live
pnpm --filter opencode-fallback run benchmark
```

`vp check` checks formatting, lint rules and TypeScript types with tsrs.
The pre-commit hook checks staged files with `vp staged`. Use `vp hooks status` to check whether the hook is active in your clone.
Use `vp fmt` to format files, `vp lint` to lint, or `vp run typecheck` for types only.
The unit tests mock the Rune and terminal interfaces.
The optional benchmark measures suggestion generation on synthetic catalogs,
isolated settings reads and saves, and eight concurrent prompts with a simulated
10 ms catalog delay. Timing results are informational. Use `--json` for comparisons.

The generated properties check benchmark inputs, duplicate catalog entries,
editor copy eligibility and tool pagination. `tests/refresh.tear.ts` overlaps
prompts, status calls, reads and saves. `tests/readers.tear.ts` checks that
saves wait for active readers and later readers see the committed settings.

The Tear tests exercise concurrent settings saves,
retry order and cooldown recovery. `tests/server.tear.ts` runs the server
plugin in memory with a virtual clock. Two sessions switch agents, encounter
rate limits and reset routes while sharing a model catalog. `tests/edits.tear.ts`
saves changes between a model request and its failure. `tests/overlap.tear.ts`
removes the last backup or disables the rule while a retry looks up models.
`tests/retry-saves.tear.ts` pauses two model switches, races up to three
editors and checks which model a queued retry uses before and after the save.
`tests/manual.tear.ts`, `tests/storage.tear.ts` and `tests/dispatch.tear.ts`
cover concurrent manual selections, interrupted writes and revocation
between retry approval and the next request. `tests/reload.tear.ts` reloads
the plugin after a switch and checks that reselecting an earlier backup
preserves the manual model and variant, even after an interrupted write.
`tests/reselection.tear.ts` delays the selection event or interrupts the
recovery write and checks the next two prompts.
Run a specific seed with `vp run test:tear --seed 19`.

The live test starts an isolated `opencode serve` with temporary configuration
and two local provider stubs. It verifies that a backup removed or disabled
during model resolution receives no request. Set `OPENCODE_BIN` to test a
different executable. No provider account is required.
