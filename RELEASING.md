# Releasing Fallback

The repository distributes Fallback directly from GitHub. Keep both packages
private in `package.json` to prevent accidental npm publication.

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

## Cut a release

1. Set the same `X.Y.Z` version in `plugins/fallback/package.json` and
   `plugins/fallback/gui/plugin.toml`. Move `Unreleased` entries in
   `plugins/fallback/CHANGELOG.md` under a new `## X.Y.Z` heading using
   `- ` bullets. Leave `## Unreleased` above it. Update the [plugin guide](plugins/fallback/README.md) examples and review
   any changes to provider routing, permissions or stored settings.
2. Merge through a passing pull request. [CI](.github/workflows/ci.yml) runs on
   pull requests and pushes to `main`. It type-checks, runs unit and Tear tests, packages the
   plugin, and runs an isolated OpenCode server against the extracted archive.
3. From a clean, up-to-date `main`, tag the reviewed commit. For example:

   ```sh
   git tag -a fallback-v0.1.0 -m "Fallback 0.1.0"
   git push origin fallback-v0.1.0
   ```

4. Only a `fallback-v*` tag push starts [Release Fallback](.github/workflows/release.yml).
   It calls CI again on the tagged commit and verifies the tag matches both manifests.
   The release job publishes the tested archive, SHA-256 checksum, installation
   command and version-specific changelog to GitHub Releases. Verify the tag install
   using the command in the release notes.

For a local dry run, run the [development checks](plugins/fallback/README.md#development) and
`bash scripts/package.sh fallback-v0.1.0`. Inspect `dist/` before tagging. This command
does not create a tag or contact GitHub.

If a job fails due to a transient error, rerun it in Actions. If a release
needs a code change, publish a new patch version. Keep published tags fixed
so users can roll back by selecting an earlier tag.
