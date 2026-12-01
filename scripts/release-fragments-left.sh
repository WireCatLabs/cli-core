#!/usr/bin/env sh
# Fails a change that collects changes/ fragments (it deletes some) but leaves others behind. A fragment that merged
# after bin/release collected would ship in this version with its entry in the next one (3.8.9 and #3575, 26 releases
# in November). The merge queue runs it on the main the release lands on, where the late fragment shows.
#
#   scripts/release-fragments-left.sh [base, default HEAD^1]
set -eu

base=${1:-HEAD^1}
collected=$(git diff --name-only --diff-filter=D "$base" HEAD -- 'changes/*.md')
[ -n "$collected" ] || exit 0
left=$(git ls-tree --name-only HEAD changes/ | grep -v '^changes/README\.md$' | grep '\.md$' || true)
[ -n "$left" ] || exit 0
for file in $left; do
  echo "::error file=$file::$file merged after this release collected changes/. On the release branch: merge origin/main, run node scripts/changelog-fragments.ts <version>, commit and push"
done
exit 1
