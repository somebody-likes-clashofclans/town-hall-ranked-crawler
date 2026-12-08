#!/usr/bin/env bash
# Downloads the latest `crawl-data` branch into ./data. Needs GH_TOKEN and GITHUB_REPOSITORY.
# Starts empty ONLY when the branch really does not exist yet: a failed download must fail the job, because a run that starts from an
# empty state and then publishes would replace the real data.
set -u
URL="https://x-access-token:${GH_TOKEN}@github.com/${GITHUB_REPOSITORY}.git"
git ls-remote --exit-code --heads "$URL" crawl-data > /dev/null 2>&1
rc=$?
if [ "$rc" -eq 2 ]; then
  echo "No crawl-data branch yet - starting with an empty data folder."
  mkdir -p data
  exit 0
elif [ "$rc" -ne 0 ]; then
  echo "::error::could not ask GitHub about the crawl-data branch (git ls-remote exit $rc)"
  exit 1
fi
for attempt in 1 2 3; do
  rm -rf data
  if git clone -q --depth 1 --branch crawl-data "$URL" data; then rm -rf data/.git; echo "Restored crawl-data (attempt $attempt)."; exit 0; fi
  sleep $((attempt * 5))
done
echo "::error::could not download the crawl-data branch"
exit 1
