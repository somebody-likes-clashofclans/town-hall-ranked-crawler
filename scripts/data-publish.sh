#!/usr/bin/env bash
# usage: data-publish.sh <folder inside data/>...      e.g.  data-publish.sh state weeks
# Publishes the folders onto the single-commit `crawl-data` branch, on top of the branch head as it is NOW.
# One commit, force-pushed with a lease (history never grows); if someone else pushed in between, it starts over on the new head.
# Needs GH_TOKEN and GITHUB_REPOSITORY. A folder that does not exist in ./data is left untouched on the branch.
set -u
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
  (
    cd .pub || exit 1
    git config user.name "crawler"; git config user.email "crawler@users.noreply.github.com"
    git checkout -q --orphan fresh
    git add -A
    git commit -q -m "snapshot $(date -u +%FT%TZ) [$*]"
    git push -q --force-with-lease="crawl-data:${base}" origin fresh:crawl-data
  )
  if [ $? -eq 0 ]; then rm -rf .pub; echo "Published [$*] on attempt $attempt."; exit 0; fi
  echo "Push did not go through (attempt $attempt): the branch moved or GitHub failed; retrying on the new head."
  sleep $((attempt * 4))
done
rm -rf .pub
echo "::error::could not publish [$*] after 6 attempts"
exit 1
