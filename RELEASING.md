# Releasing plugins

The repository distributes each plugin directly from GitHub Releases. Keep
every plugin package private in `package.json` to prevent accidental npm
publication.

A plugin lives in `plugins/<slug>/`. Its release tag is
`<slug>-v<X.Y.Z>`; for example, Fallback releases are tagged
`fallback-v0.1.0`. The slug must be lowercase kebab-case, the package name must
be `opencode-<slug>`, and the same version must appear in the plugin's
`package.json`, its `src/plugin.toml` when it has a Rune GUI, and a populated
version section in its changelog. Keep the root workspace private and unversioned.

## Release pull requests

[Release Please](.github/workflows/release-please.yml) proposes changes on
pushes to `main`. It reads the [package list](release-please-config.json) and
[versions](.release-please-manifest.json) through GitHub. It never checks out
or runs project code. The pinned action uses `GITHUB_TOKEN` with contents and
pull request write access. `skip-github-release: true` leaves tags and
publication to the separate [Release workflow](.github/workflows/release.yml).

**Activation:** the owner must allow GitHub Actions to create pull requests
under Settings → Actions → General → Workflow permissions. Keep the default
token read-only. `scripts/protect-github.sh --apply` turns that permission
off again. If it is disabled, use a human-authored release PR with the same
files and checks. No extra secret is needed.

1. Squash with the reviewed Conventional Commit title. Files determine the
   plugin; the scope alone doesn't. `fix` proposes a patch, `feat` a minor
   release and a breaking change a major release. Review any `Release-As`
   trailer before merge. The initial Fallback baseline is `fallback-v0.1.0`;
   the bootstrap SHA limits history only when a release or tag is missing.
2. Review the separate `chore(<slug>): release X.Y.Z` PR. Confirm the manifest,
   plugin package, optional GUI version and changelog agree. Move any relevant
   `Unreleased` bullets into the generated section, especially changes from
   before Conventional Commits. Check permissions, privacy and install examples.
   Recheck manual edits after the bot updates its branch.
3. Inspect the diff before approving workflow runs. GitHub may hold
   `GITHUB_TOKEN` PR events for approval or suppress recursive runs. If `check`
   is missing, a maintainer can close and reopen the PR to trigger read-only
   CI. Require the current head to pass and the owner to review it. Never use
   `pull_request_target` to execute proposed code. Squash only after approval.

## Register a plugin

Publish the scaffold's reviewed first version using the tag procedure below.
Then add `plugins/<slug>` with the published version to the manifest and
`{ "component": "<slug>" }` under that path in `packages`. For Rune plugins
copy Fallback's `extra-files` mapping for `src/plugin.toml`. Leave the
workspace root out. Registering after publication gives each plugin a real
starting tag and avoids a second initial bump.

## First publication

1. Review the files and commit author details before making the repository
   public. The installation examples assume `tobiasfoerg/opencode-plugins`.
2. Push `main` to GitHub and enable GitHub Actions. Allow the release job
   to write repository contents. No npm credentials or personal tokens are needed.
3. After the initial `check` passes, review `scripts/protect-github.sh` and
   run `bash scripts/protect-github.sh --apply` as the owner with GitHub CLI
   and `jq`. Verify the four rulesets and security settings on GitHub before
   accepting contributions or pushing tags. The script stops on an API error;
   earlier changes remain applied. Rerunning updates its named rulesets.
4. Verify the Git installation from a clean OpenCode profile using
   `opencode plugin add 'github:tobiasfoerg/opencode-plugins#main::path:plugins/fallback'`.
   Check `/fallback show`, open `/fallback init` and cancel, and confirm the
   terminal and Rune editors load.

## Plugin package contract

Each plugin directory contains `package.json`, `README.md`, `CHANGELOG.md` and
a `LICENSE` identical to the repository license. Its `package.json` declares:

- `private: true`, name `opencode-<slug>` and a stable `X.Y.Z` version;
- `exports` pointing at public entry files (and `./gui-experimental` pointing
  at `src/plugin.toml` for a Rune GUI);
- `files`, the exact archive allowlist: `README.md`, `LICENSE`, `CHANGELOG.md`,
  `src/*.ts`, `src/lib/*.ts`, and `src/plugin.toml` when the plugin has a Rune
  GUI. Public entries and implementations must match these patterns; tests,
  fixtures and development configuration stay out of the archive;
- scripts `test`, `verify` and `package`. Plugins with Tear models also provide
  `test:tear`; plugins with live checks also provide `test:live`. A new plugin
  with only a server and unit tests does not need Tear or live checks.

Run `vp create plugin --no-interactive -- --name <slug>` to scaffold a plugin.
See the [generator options](README.md#add-a-plugin) for optional features. Use
`pnpm --filter opencode-<slug> verify` to run its unit, Tear, package,
archive and live checks. `bash scripts/package.sh <slug>` packages the current
version; `bash scripts/package.sh <slug>-v<X.Y.Z>` validates an exact release
tag and packages it; `bash scripts/package.sh --all` packages every plugin.
`bash scripts/verify-package.sh <tag>` checks an existing archive, checksum
and release notes, extracts the archive to a temporary directory and verifies
its complete file list and contents against the plugin's `files` allowlist.
Live checks receive the extracted plugin directory in `PLUGIN_DIR`.

## Review policy

Only invited collaborators and the owner can open pull requests. Prior
contributions do not grant access. Keep issues open for public feedback.
Collaborators on a personal repository have write access, so invite only
trusted maintainers.

Require a pull request, resolved discussions and up-to-date `check` results
from GitHub Actions for `main`. Admins can bypass the separate owner-review
rule for their own PRs. Use this exception only for self-authored changes.
Inspect workflow and script changes before approving external runs. The PR
job runs OpenCode against local stubs without any provider secrets.

### OpenCode PR reviews

Add `OPENAI_API_KEY` as an [environment secret](https://github.com/tobiasfoerg/opencode-plugins/settings/environments)
in `opencode-review`, restricted to the `main` branch. Use a dedicated OpenAI
API project with billing, access to `gpt-6.3-astra` and permission to create
Responses. Set usage alerts. A ChatGPT subscription does not fund API calls.
One key covers all plugins in this repository. Leave it unset to skip reviews.

The separate review workflow sends the public diff to OpenAI on opening,
reopening, marking ready or updating a collaborator PR to `main`. Diffs above
100,000 bytes are skipped. The workflow never checks out the PR. It posts
an advisory comment and cannot satisfy the required owner review. To retry,
use **Actions → OpenCode PR review → Run workflow** on `main` with the PR number.

Only admins can create `*-v*` tags. Nobody can move or delete them under
these rules. Check the version and commit **before** pushing a tag.

## Continuous integration

[CI](.github/workflows/ci.yml) runs on pull requests, pushes to `main` and as
the verification job for releases. It has read-only repository permissions and
never publishes anything.

- The `repository` job validates release tags, determines affected plugins and
  runs formatting, lint, type checks, repository tests and dependency audits.
  A release tag must be
  strictly formed `<slug>-v<X.Y.Z>`, point at a commit on `main`, and match the
  plugin's manifest before tests can continue.
- Plugin jobs run only for plugins affected by the change. A change under one
  `plugins/<slug>/` directory selects that plugin; changes to repository-wide
  files, the lockfile, workflows or deleted/shared plugin paths select every
  plugin. Each selected plugin runs its unit tests with coverage, existing
  Tear tests, builds its package and runs archive and live checks against the
  extracted archive. A new plugin with only unit tests skips absent Tear and
  live checks.
- The dependency audit fails on high or critical vulnerabilities in production
  dependencies. Existing development dependency advisories are reported in the
  job log and step summary but are advisory and do not fail the run. Review
  them when updating the lockfile.
- The final `check` job aggregates all results and remains the required status
  check for `main`. An empty diff runs every plugin.

## Cut a release

1. Check the reviewed release PR or first publication. The packager accepts
   `## X.Y.Z` and Release Please's dated compare headings. It extracts only
   the matching section and normalizes `* ` bullets to `- ` for publication.
2. Run `vp run verify` from the repository root to verify the repository and
   every plugin locally, or `pnpm --filter opencode-<slug> verify` for just the
   plugin. Merge through a passing pull request.
3. After separate publication approval, verify the exact merge SHA on
   `main` and sign the tag on that commit. For example:

   ```sh
    git tag -s sample-clock-v0.1.0 "$reviewed_sha" -m "Sample Clock 0.1.0"
    git push origin sample-clock-v0.1.0
   ```

4. Only a `*-v*` tag push starts [Release](.github/workflows/release.yml). The
   workflow first validates the tag syntax, then calls CI again on the tagged
   commit. CI confirms the tag points to a commit on `main`, matches the plugin
   manifests and changelog, and produces the archive after testing it. The
   verified plugin job uploads the archive, checksum and release notes as an
   artifact named `plugin-package-<slug>`.
5. The `publish` job has repository contents write permission, downloads only
   that tested artifact, verifies the archive checksum and filename, appends the
   installation command for `plugins/<slug>` to the release notes and creates
   the GitHub Release with `gh release create --verify-tag`. It does not check
   out or rebuild the code. Verify the tag install using the command in the
   release notes.
6. Confirm the release URL and tag commit, download both assets and check
   `shasum -a 256 -c <tag>.tar.gz.sha256`. Only then remove `autorelease: pending`
   from the merged release PR and mark it `autorelease: tagged`. A merged PR
   left pending blocks new release PRs across the repository. The next `main`
   push uses the published version as its baseline.

The release archive is named `<slug>-v<X.Y.Z>.tar.gz` and extracts to a single
`<slug>/` directory containing `package.json` and the paths matched by the
plugin's `files` allowlist. The release includes the `.sha256` checksum as an
asset and uses the generated Markdown as the release description.

For a local dry run, run `vp run verify` or the commands in the
[plugin package contract](#plugin-package-contract) and inspect `dist/` before
tagging. These commands do not create a tag or contact GitHub.

If a job fails due to a transient error, rerun it in Actions. If a release
needs a code change, publish a new patch version. Keep published tags fixed
so users can roll back by selecting an earlier tag.
