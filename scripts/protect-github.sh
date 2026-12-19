#!/usr/bin/env bash
set -euo pipefail

repo=tobiasfoerg/opencode-plugins
api="repos/$repo"
export GH_HOST=github.com
if [[ ${1-} != --apply || $(gh api user --jq .login) != tobiasfoerg ]]; then
    echo "Run as tobiasfoerg with --apply to configure github.com/$repo" >&2
    exit 1
fi
gh api "$api" | jq -e '.permissions.admin and .visibility == "public" and .default_branch == "main"' >/dev/null
gh api -X PATCH "$api" -F has_issues=true -F has_pull_requests=true \
    -f pull_request_creation_policy=collaborators_only |
    jq -e '.has_issues and .pull_request_creation_policy == "collaborators_only"' >/dev/null

# Manage only our named rulesets. Leave unrelated repository rules alone.
ruleset() {
    local name=$1 target=$2 ref=$3 bypass=$4 rules id method=POST path="$api/rulesets"
    rules=$(cat)
    id=$(gh api --paginate "$path" | jq -r --arg name "$name" '.[] | select(.name == $name and .source_type == "Repository") | .id')
    if [[ -n "$id" ]]; then
        method=PUT
        path="$path/$id"
    fi
    jq -n --arg name "$name" --arg target "$target" --arg ref "$ref" \
        --argjson rules "$rules" --argjson bypass "$bypass" \
        '{name:$name,target:$target,enforcement:"active",rules:$rules,bypass_actors:$bypass,
          conditions:{ref_name:{include:[$ref],exclude:[]}}}' |
        gh api -X "$method" "$path" --input - --jq '[.name, .enforcement] | @tsv'
}

ruleset 'Protected main' branch refs/heads/main '[]' <<'JSON'
[
  {"type":"deletion"},
  {"type":"non_fast_forward"},
  {"type":"pull_request","parameters":{
    "required_approving_review_count":0,"dismiss_stale_reviews_on_push":false,
    "require_code_owner_review":false,"require_last_push_approval":false,
    "required_review_thread_resolution":true
  }},
  {"type":"required_status_checks","parameters":{
    "strict_required_status_checks_policy":true,
    "required_status_checks":[{"context":"check","integration_id":15368}]
  }}
]
JSON

# Repository role 5 is admin. Only the review requirement can be bypassed
# by admins; main still requires a PR and successful CI.
ruleset 'Owner review' branch refs/heads/main '[{"actor_type":"RepositoryRole","actor_id":5,"bypass_mode":"pull_request"}]' <<'JSON'
[{"type":"pull_request","parameters":{
  "required_approving_review_count":1,"dismiss_stale_reviews_on_push":true,
  "require_code_owner_review":true,"require_last_push_approval":false,
  "required_review_thread_resolution":true
}}]
JSON

ruleset 'Release maintainers' tag 'refs/tags/*-v*' '[{"actor_type":"RepositoryRole","actor_id":5,"bypass_mode":"always"}]' <<'JSON'
[{"type":"creation"}]
JSON
ruleset 'Lock release tags' tag 'refs/tags/*-v*' '[]' <<'JSON'
[{"type":"update"},{"type":"deletion"}]
JSON

gh api -X PUT "$api/actions/permissions/workflow" -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false
gh api -X PUT "$api/actions/permissions/fork-pr-contributor-approval" -f approval_policy=all_external_contributors
gh api -X PUT "$api/immutable-releases"
gh api -X PUT "$api/private-vulnerability-reporting"
gh api -X PUT "$api/vulnerability-alerts"
gh api -X PATCH "$api" --input - --jq .security_and_analysis <<'JSON'
{"security_and_analysis":{"secret_scanning":{"status":"enabled"},"secret_scanning_push_protection":{"status":"enabled"}}}
JSON
