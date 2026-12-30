#!/usr/bin/env bash
# Gets a token for this run from GitHub and hands the mail to the Worker.
set -euo pipefail

if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || [ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]; then
  echo "::error::facteur needs 'id-token: write' in the job's permissions"
  exit 1
fi

answer=$(mktemp)
trap 'rm -f "$answer"' EXIT

# Saves the last answer in $answer. curl empties a file before it tries again,
# but on standard output a failed answer would stay in front of the good one.
#
# Tokens go to curl through a file descriptor, because arguments show up in the
# list of processes. A retry can deliver a mail twice when only the answer got
# lost, and that is better than losing a warning.
request() {
  local token=$1
  shift
  curl --fail-with-body --silent --show-error --max-time 20 --output "$answer" \
    --retry 3 --retry-all-errors --retry-delay "${FACTEUR_RETRY_DELAY:-3}" --retry-max-time 150 \
    -H @<(printf 'Authorization: Bearer %s\n' "$token") "$@"
}

audience=$(jq -rn --arg url "$FACTEUR_URL" '$url | @uri')
request "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=$audience"
token=$(jq -er .value "$answer")
echo "::add-mask::$token"
: >"$answer" # Or it would be printed below if the Worker can't be reached.

# The Worker cuts what is too long as well. This keeps its size limit away.
status=0
jq -n --arg title "$FACTEUR_TITLE" --arg text "$FACTEUR_TEXT" \
  '{title: $title[:500], text: $text[:10001]}' |
  request "$token" -H 'Content-Type: application/json' --data-binary @- "$FACTEUR_URL/" || status=$?
cat "$answer"
echo
exit "$status"
