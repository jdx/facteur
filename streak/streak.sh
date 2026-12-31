#!/usr/bin/env bash
# Tells whether a failed run still needs a mail: not if one was sent since the
# workflow last passed, and not if the workflow has passed again meanwhile.
#
# A mail counts only if its step succeeded, so a mail that couldn't be sent
# doesn't silence the next failure.
set -euo pipefail

repo="repos/$GITHUB_REPOSITORY"

answer() {
  echo "$2"
  echo "send=$1" >>"$GITHUB_OUTPUT"
  exit 0
}

# When the workflow last passed on this branch. `updated_at` is when a run's
# latest attempt ended, so an old run that passed when it was repeated counts
# from then. Pull requests say nothing about the branch.
encoded=$(jq -rn --arg branch "$BRANCH" '$branch | @uri')
passed=""
page=1
while :; do
  runs=$(gh api "$repo/actions/workflows/$WORKFLOW_ID/runs?branch=$encoded&status=success&per_page=100&page=$page")
  passed=$(jq -r '[.workflow_runs[] | select(.event | startswith("pull_request") | not) | .updated_at] | max // ""' <<<"$runs")
  if [ -n "$passed" ] || [ "$(jq '.workflow_runs | length' <<<"$runs")" -lt 100 ]; then break; fi
  page=$((page + 1))
done

# That list only knows each run's latest attempt. If this failure is a repeated
# run, an earlier attempt of it may have passed.
for ((n = 1; n < ATTEMPT; n++)); do
  at=$(gh api "$repo/actions/runs/$RUN_ID/attempts/$n" | jq -r 'select(.conclusion == "success") | .updated_at')
  if [[ "$at" > "$passed" ]]; then passed=$at; fi
done

if [[ "$passed" > "$FAILED_AT" ]]; then
  answer false "$WORKFLOW passed at $passed, after this failure"
fi

# Runs of the calling workflow since then, and earlier attempts of this one.
# A run that did nothing was about a run that passed, or about another branch.
self=$(gh api "$repo/actions/runs/$GITHUB_RUN_ID" | jq .workflow_id)
since=""
if [ -n "$passed" ]; then since="&created=$(jq -rn --arg at ">$passed" '$at | @uri')"; fi
earlier=$(gh api --paginate "$repo/actions/workflows/$self/runs?status=completed&per_page=100$since" |
  jq -r --arg self "$GITHUB_RUN_ID" \
    '.workflow_runs[] | select(.conclusion != "skipped" and (.id | tostring) != $self) | .id')

for id in $earlier "$GITHUB_RUN_ID"; do
  # GitHub puts the name of the calling job in front.
  sent=$(gh api --paginate "$repo/actions/runs/$id/jobs?filter=all&per_page=100" |
    jq -s --arg job " / mail ($WORKFLOW)" '[.[].jobs[] | select(.name | endswith($job)) | .steps[]? |
      select(.name == "Send the mail" and .conclusion == "success")] | length')
  if [ "$sent" != 0 ]; then
    answer false "Run $id sent a mail about this already"
  fi
done
answer true "No mail since ${passed:-the first run}"
