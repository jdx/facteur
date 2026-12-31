#!/usr/bin/env bash
# Tells whether a failed run still needs a mail: not if one was sent since the
# workflow last passed, and not if the workflow has passed again meanwhile.
#
# A mail counts only if its step succeeded, so a mail that couldn't be sent
# doesn't silence the next failure.
set -euo pipefail

repo="repos/$GITHUB_REPOSITORY/actions"

answer() {
  echo "$2"
  echo "send=$1" >>"$GITHUB_OUTPUT"
  exit 0
}

# When the last mail about this workflow went out. Skipped runs are left out of
# the search, because GitHub lists 1,000 runs at most. A caller can have other
# jobs, so its run may have failed or still be running.
self=$(gh api "$repo/runs/$GITHUB_RUN_ID" | jq .workflow_id)
callers=$GITHUB_RUN_ID # an earlier attempt of this run may have sent it
for status in success failure cancelled in_progress; do
  callers+=$'\n'$(gh api --paginate "$repo/workflows/$self/runs?status=$status&per_page=100" | jq '.workflow_runs[].id')
done
mapfile -t callers < <(grep . <<<"$callers" | sort -rnu)
mailed=""
for id in "${callers[@]}"; do
  # GitHub puts the name of the calling job in front.
  mailed=$(gh api --paginate "$repo/runs/$id/jobs?filter=all&per_page=100" |
    jq -rs --arg id ", $WORKFLOW_ID)" '[.[].jobs[] | select(.name | contains(" / mail (") and endswith($id)) |
      select(any(.steps[]?; .name == "Send the mail" and .conclusion == "success")) | .completed_at | values] | max // ""')
  if [ -n "$mailed" ]; then break; fi
done
if [[ "$mailed" > "$FAILED_AT" ]]; then
  answer false "A mail went out at $mailed, after this failure"
fi

# When the workflow last passed after that mail, or else after this failure.
# Older runs can have passed since then, but GitHub only lets them be repeated
# for 30 days. Pull requests say nothing about the branch.
after=${mailed:-$FAILED_AT}
query=$(jq -rn --arg branch "$BRANCH" --arg after "$after" \
  '"branch=\($branch | @uri)&created=\(">=\($after | fromdate - 31 * 86400 | todate)" | @uri)&per_page=100"')
runs() {
  gh api --paginate "$repo/workflows/$WORKFLOW_ID/runs?status=$1&$query" |
    jq -c --arg after "$after" '.workflow_runs[] | select((.event | startswith("pull_request") | not) and .updated_at > $after)'
}
passed=$(runs success | jq -rs 'map(.updated_at) | max // ""')

# That list only knows each run's latest attempt. A run may have passed before
# it was repeated and failed.
if [ -z "$passed" ]; then
  for status in failure cancelled timed_out; do
    while read -r id attempts; do
      for ((n = 1; n < attempts; n++)); do
        at=$(gh api "$repo/runs/$id/attempts/$n" </dev/null | jq -r 'select(.conclusion == "success") | .updated_at')
        if [[ "$at" > "$after" && "$at" > "$passed" ]]; then passed=$at; fi
      done
    done < <(runs "$status" | jq -r 'select(.run_attempt > 1) | "\(.id) \(.run_attempt)"')
  done
fi

if [[ "$passed" > "$FAILED_AT" ]]; then
  answer false "The workflow passed at $passed, after this failure"
elif [ -n "$mailed" ] && [ -z "$passed" ]; then
  answer false "A mail went out at $mailed, and the workflow hasn't passed since"
fi
answer true "This failure needs a mail"
