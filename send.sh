#!/usr/bin/env bash
# Gets a token for this run from GitHub and hands the mail to the Worker.
set -euo pipefail

if [ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || [ -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]; then
  echo "::error::facteur needs 'id-token: write' in the job's permissions"
  exit 1
fi

# Plain http would show the mail and the token to others. Only the tests use it.
if ! [[ "$FACTEUR_URL" =~ ^https:// || "$FACTEUR_URL" =~ ^http://127\.0\.0\.1:[0-9]+/?$ ]]; then
  echo "::error::facteur's url has to start with https://"
  exit 1
fi

# The Worker's AUDIENCE has no slash at the end, and it has to match exactly.
FACTEUR_URL=${FACTEUR_URL%/}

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

# The Worker refuses longer HTML. A mail without it is better than none, so
# every problem with the file is only a warning.
html=/dev/null
if [ -n "${FACTEUR_HTML_FILE:-}" ]; then
  if ! [ -f "$FACTEUR_HTML_FILE" ] || ! [ -r "$FACTEUR_HTML_FILE" ]; then
    echo "::warning::facteur can't read html-file, so the mail has only the text"
  elif [ "$(wc -c <"$FACTEUR_HTML_FILE")" -gt 100000 ]; then
    echo "::warning::html-file is larger than 100,000 bytes, so the mail has only the text"
  else
    html=$FACTEUR_HTML_FILE
  fi
fi

# Sends the mail with the HTML in the file $1. Other arguments go to curl.
# The Worker cuts what is too long as well. This keeps its size limit away.
send() {
  local file=$1
  shift
  jq -n --arg title "$FACTEUR_TITLE" --arg text "$FACTEUR_TEXT" --rawfile html "$file" \
    '{title: $title[:500], text: $text[:10001]} + if $html == "" then {} else {html: $html} end' |
    request "$token" -H 'Content-Type: application/json' --data-binary @- "$@" "$FACTEUR_URL/"
}

# HTML can still be refused: escaped as JSON it can get too large, and a Worker
# from before HTML takes less. Trying that again would only use up the limit of
# mails a minute, so curl doesn't. It then doesn't repeat most connection errors
# either, so that happens here. 22 is an answer with an error, and 28 a timeout,
# which curl has already repeated.
send_html() {
  local code try
  for try in 1 2 3 4; do
    code=0
    send "$html" --no-retry-all-errors || code=$?
    case $code in 0 | 22 | 28) break ;; esac
    [ "$try" -eq 4 ] || sleep "${FACTEUR_RETRY_DELAY:-3}"
  done
  return "$code"
}

status=0
if [ "$html" = /dev/null ]; then
  send /dev/null || status=$?
elif ! send_html; then
  cat "$answer"
  echo
  echo "::warning::the mail with HTML wasn't accepted, so facteur sends only the text"
  : >"$answer"
  send /dev/null || status=$?
fi
cat "$answer"
echo
# A redirect or some other page is no error for curl, but it sent no mail.
if [ "$status" -eq 0 ] && ! jq -e '.ok == true' "$answer" >/dev/null 2>&1; then
  echo "::error::this answer isn't from facteur, so no mail was sent"
  status=1
fi
exit "$status"
