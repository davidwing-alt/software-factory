#!/usr/bin/env bash
# Commits the staged changes as the factory's GitHub App and pushes them to a factory/* branch.
# Usage: push.sh <branch> <commit message>     env: APP_TOKEN, APP_SLUG
# Pushing with the App's token (not GITHUB_TOKEN) is what makes the target repo's CI run on the branch and PR.
set -euo pipefail
branch="$1"; message="$2"
[[ "$branch" == factory/* ]] || { echo "::error::Refusing to push to $branch: the factory only pushes to factory/* branches."; exit 1; }
: "${APP_TOKEN:?}" "${APP_SLUG:?}"
bot_id=$(GH_TOKEN="$APP_TOKEN" gh api "/users/${APP_SLUG}%5Bbot%5D" --jq .id)
git config user.name "${APP_SLUG}[bot]"
git config user.email "${bot_id}+${APP_SLUG}[bot]@users.noreply.github.com"
if git diff --cached --quiet; then echo "Nothing to commit."; else git commit -q -m "$message"; fi
git push -q "https://x-access-token:${APP_TOKEN}@github.com/${GITHUB_REPOSITORY}.git" "HEAD:refs/heads/${branch}"
echo "pushed $(git rev-parse --short HEAD) to $branch"
