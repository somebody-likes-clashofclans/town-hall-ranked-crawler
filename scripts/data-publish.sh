#!/usr/bin/env bash
# usage: data-publish.sh <folder inside data/>...      e.g.  data-publish.sh state weeks
# Publishes the folders onto the single-commit `crawl-data` branch, on top of the branch head as it is NOW.
# One commit, force-pushed with a lease (history never grows); if someone else pushed in between, it starts over on the new head.
# Needs GH_TOKEN and GITHUB_REPOSITORY. A folder that does not exist in ./data is left untouched on the branch.
#
# GitHub rejects the whole push when ANY file in it is over 100 MB, so before committing every file over MAX_FILE_MB (default 90) is dealt with:
#   export/ and stats/  (derived, can be rebuilt)  -> the file is left out of the snapshot with a warning; the rest is published
#   state/ and weeks/   (the crawl itself)         -> the script stops with an error and publishes nothing, instead of publishing half of it
# A push that GitHub declines for good (file too large, push protection) is not retried: the retries only help when the branch moved.
set -u
MAX_MB="${MAX_FILE_MB:-90}"
URL="https://x-access-token:${GH_TOKEN}@github.com/${GITHUB_REPOSITORY}.git"
have=0
for d in "$@"; do [ -e "data/$d" ] && have=1; done
if [ "$have" -eq 0 ]; then echo "Nothing to publish (none of: $*)."; exit 0; fi
for attempt in 1 2 3 4 5 6; do
  rm -rf .pub
  if git clone -q --depth 1 --branch crawl-data "$URL" .pub 2> /dev/null; then
    base=$(git -C .pub rev-parse HEAD)
  elif [ "$(git ls-remote --heads "$URL" crawl-data 2> /dev/null | wc -l)" -eq 0 ]; then
    mkdir .pub; git -C .pub init -q -b crawl-data; git -C .pub remote add origin "$URL"; base=""
  else
    echo "could not download crawl-data (attempt $attempt)"; sleep $((attempt * 3)); continue
  fi
  for d in "$@"; do
    if [ -e "data/$d" ]; then rm -rf ".pub/$d"; mkdir -p ".pub/$(dirname "$d")"; cp -a "data/$d" ".pub/$d"; fi
  done

  # ---- size guard (also catches oversized files that were already on the branch, e.g. a players.csv from an older layout) ----
  limit=$(( MAX_MB * 1024 * 1024 ))
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    rel="${f#.pub/}"; mb=$(( $(stat -c %s "$f") / 1048576 ))
    case "$rel" in
      state/*|weeks/*)
        echo "::error::$rel is $mb MB, over the $MAX_MB MB limit. Refusing to publish a partial crawl state."; rm -rf .pub; exit 1 ;;
      *)
        echo "::warning::$rel is $mb MB, over the $MAX_MB MB limit: left out of this snapshot so the rest can be published."; rm -f "$f" ;;
    esac
  done < <(find .pub -path .pub/.git -prune -o -type f -size +"${limit}"c -print)

  (
    cd .pub || exit 1
    git config user.name "crawler"; git config user.email "crawler@users.noreply.github.com"
    git checkout -q --orphan fresh
    git add -A
    git commit -q -m "snapshot $(date -u +%FT%TZ) [$*]"
    git push -q --force-with-lease="crawl-data:${base}" origin fresh:crawl-data 2> /tmp/data-publish-push.err
  )
  rc=$?
  if [ "$rc" -eq 0 ]; then rm -rf .pub; echo "Published [$*] on attempt $attempt."; exit 0; fi
  sed -e "s#${GH_TOKEN}#***#g" /tmp/data-publish-push.err 2> /dev/null | tail -n 15
  if grep -qE 'GH001|exceeds GitHub|pre-receive hook declined|File .* is [0-9.]+ MB' /tmp/data-publish-push.err 2> /dev/null; then
    echo "::error::GitHub declined the push for good (file too large or push protection). Retrying would not help."; rm -rf .pub; exit 1
  fi
  echo "Push did not go through (attempt $attempt): the branch moved or GitHub failed; retrying on the new head."
  sleep $((attempt * 4))
done
rm -rf .pub
echo "::error::could not publish [$*] after 6 attempts"
exit 1
