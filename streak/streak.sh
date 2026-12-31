#!/usr/bin/env bash
# Tells whether a failed run still needs a mail: not if one was sent since the
# workflow last passed, and not if the workflow has passed again meanwhile.
#
# Each run leaves a mark: a step that sent a mail, or one that stayed quiet
# because of an earlier mail. So the newest mark is enough to go on. When it
# isn't clear, there is a mail: one too many is better than one too few.
set -euo pipefail

repo="repos/$GITHUB_REPOSITORY/actions"

answer() {
  echo "$2"
  echo "result=$1" >>"$GITHUB_OUTPUT"
  exit 0
}

# Everything but `skipped`: GitHub lists 1,000 runs at most, and those would
# take up most of them. Runs of a caller with other jobs can have any of these.
unfinished=(in_progress queued pending requested waiting)
failed=(failure cancelled timed_out action_required)

# The newest mark about this workflow, and since when it holds. A mail counts
# from when it was sent. A quiet run counts from its start, because it can have
# missed a pass after that.
self=$(gh api "$repo/runs/$GITHUB_RUN_ID" | jq .workflow_id)
callers=""
for status in success "${failed[@]}" "${unfinished[@]}"; do
  callers+=$'\n'$(gh api "$repo/workflows/$self/runs?status=$status&per_page=50" | jq '.workflow_runs[].id')
done
# This run too, however old it is: an earlier attempt of it may have left it.
mapfile -t callers < <({ sort -rnu <<<"$callers" | head -n 50; echo "$GITHUB_RUN_ID"; } | grep . | sort -rnu)
mark=""
for id in "${callers[@]}"; do
  # GitHub puts the name of the calling job in front.
  mark=$(gh api --paginate "$repo/runs/$id/jobs?filter=all&per_page=100" |
    jq -rs --arg job " / mail ($WORKFLOW_ID, " '
      def did($step): any(.steps[]?; .name == $step and .conclusion == "success");
      [.[].jobs[] | select(.name | contains($job)) |
        if did("Send the mail") then .completed_at elif did("Stay quiet") then .started_at else empty end | values] | max // ""')
  if [ -n "$mark" ]; then break; fi
done
if [[ "$mark" > "$FAILED_AT" ]]; then
  answer nothing "Run $id looked after a later failure, at $mark"
fi

# When the workflow last passed after that, or else after this failure. An
# older run can have passed since then: GitHub lets it be repeated for 30 days,
# and a run can take 35. Pull requests say nothing about the branch.
after=${mark:-$FAILED_AT}
query=$(jq -rn --arg branch "$BRANCH" --arg after "$after" \
  '"branch=\($branch | @uri)&created=\(">=\($after | fromdate - 66 * 86400 | todate)" | @uri)&per_page=100"')
runs() {
  gh api --paginate "$repo/workflows/$WORKFLOW_ID/runs?status=$1&$query" |
    jq -c --arg after "$after" '.workflow_runs[] | select((.event | startswith("pull_request") | not) and .updated_at > $after)'
}
passed=$(runs success | jq -rs 'map(.updated_at) | max // ""')

# That only shows each run's latest attempt. A run may have passed before it was
# repeated.
for status in "${failed[@]}" "${unfinished[@]}"; do
  repeated=$(runs "$status" | jq -r 'select(.run_attempt > 1) | "\(.id) \(.run_attempt)"')
  while read -r id attempts; do
    for ((n = 1; n < attempts; n++)); do
      at=$(gh api "$repo/runs/$id/attempts/$n" </dev/null | jq -r 'select(.conclusion == "success") | .updated_at')
      if [[ "$at" > "$after" && "$at" > "$passed" ]]; then passed=$at; fi
    done
  done <<<"$repeated"
done

if [[ "$passed" > "$FAILED_AT" ]]; then
  answer nothing "The workflow passed at $passed, after this failure"
elif [ -n "$mark" ] && [ -z "$passed" ]; then
  answer quiet "There was a mail, and the workflow hasn't passed since"
fi
answer send "This failure needs a mail"
