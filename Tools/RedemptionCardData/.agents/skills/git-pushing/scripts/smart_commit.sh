#!/bin/bash
set -e

# Default commit message if none provided
NO_PUSH=false
MESSAGE=""

for arg in "$@"; do
  if [ "$arg" == "--no-push" ]; then
    NO_PUSH=true
  elif [ -z "$MESSAGE" ]; then
    MESSAGE="$arg"
  fi
done

MESSAGE="${MESSAGE:-chore: update code}"

# Add all changes
git add .

# Commit with the provided message
git commit -m "$MESSAGE"

if [ "$NO_PUSH" = true ]; then
  echo "✅ Successfully committed locally (Push skipped: --no-push)"
else
  # Get current branch name
  BRANCH=$(git rev-parse --abbrev-ref HEAD)

  # Push to remote, setting upstream if needed
  git push -u origin "$BRANCH"

  echo "✅ Successfully pushed to $BRANCH"
fi
