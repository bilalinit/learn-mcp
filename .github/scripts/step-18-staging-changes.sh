#!/usr/bin/env bash
set -u

before=${1:-}
after=${2:-}
if [[ ! "$before" =~ ^[0-9a-f]{40}$ || ! "$after" =~ ^[0-9a-f]{40}$ ]]; then
  echo '::warning::Step 18 staging skipped because the push range is unavailable.' >&2
  echo 'changed=false'
  exit 0
fi

# Git's exit code 1 indicates changes. Any other error leaves staging disabled.
git diff --quiet --no-ext-diff --no-textconv "$before" "$after" -- step-18-deploy-and-test/
case $? in
  0) echo 'changed=false' ;;
  1) echo 'changed=true' ;;
  *)
    echo '::warning::Step 18 staging skipped because Git could not compare the push range.' >&2
    echo 'changed=false'
    ;;
esac
