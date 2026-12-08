#!/usr/bin/env bash
# usage: guard.sh <workflow-file> <window-minutes>
# Only the cron-fallback runs use this. The Discord bot normally starts every workflow (workflow_dispatch); a scheduled run skips itself
# while the bot is evidently alive (it started a run of this workflow inside the window) or while a run of this workflow is still going.
# Needs GH_TOKEN, EVENT, GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_OUTPUT.
set -u
skip=false
if [ "${EVENT:-}" = "schedule" ]; then
  now=$(date +%s)
  rows=$(gh api "repos/${GITHUB_REPOSITORY}/actions/workflows/$1/runs?per_page=30" \
    --jq ".workflow_runs[] | select(.id != ${GITHUB_RUN_ID}) | select(.conclusion != \"cancelled\" and .conclusion != \"skipped\") | [.event, .status, .created_at] | @tsv" 2>/dev/null || true)
  while IFS=$'\t' read -r ev status t; do
    [ -z "${t:-}" ] && continue
    age=$(( now - $(date -d "$t" +%s) ))
    if [ "$status" != "completed" ] && [ "$age" -lt 4200 ]; then skip=true; echo "A run of $1 is still going (started $t) - skipping this fallback run."; fi
    if [ "$ev" = "workflow_dispatch" ] && [ "$age" -lt $(( $2 * 60 )) ]; then skip=true; echo "The bot started a run of $1 at $t - skipping this fallback run."; fi
  done <<< "$rows"
fi
echo "skip=$skip" >> "$GITHUB_OUTPUT"
