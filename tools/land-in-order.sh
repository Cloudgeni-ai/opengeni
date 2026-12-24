#!/bin/bash
# land-in-order.sh <main> <branch> <PR number>...: does <branch> still merge after these PRs have landed, in this order?
# Run it in a clone of the repository. Every PR's own head is merged into main and squashed, one after another, the way
# the merge queue lands them. A conflict in the landing itself shows here; the finished tree of a batch would hide it.
set -e
main=$(git rev-parse "$1"); branch=$2; shift 2
export GIT_AUTHOR_NAME=landing GIT_AUTHOR_EMAIL=landing@localhost GIT_COMMITTER_NAME=landing GIT_COMMITTER_EMAIL=landing@localhost
for n in "$@"; do
  git fetch -q https://github.com/Cloudgeni-ai/opengeni.git "+refs/pull/$n/head:refs/landing/$n"
  if out=$(git merge-tree --write-tree --name-only "$main" "refs/landing/$n"); then
    main=$(git commit-tree "$(head -1 <<<"$out")" -p "$main" -m "#$n")
  else
    echo "#$n conflicts and stays out:"; sed -n '2,/^$/p' <<<"$out"
  fi
done
echo "simulated main: $main"
if out=$(git merge-tree --write-tree --name-only "$main" "$branch"); then
  tree=$(head -1 <<<"$out"); echo "$branch merges cleanly"
  git diff --shortstat "$main" "$tree"
else
  echo "$branch conflicts:"; sed -n '2,/^$/p' <<<"$out"; exit 1
fi
