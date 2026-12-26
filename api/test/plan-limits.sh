#!/bin/bash
# The three document limits have to agree.
#
# A document is refused by MAX_PLAN_CHARS (api/routes/assist.js), carried by
# DOC_BUDGET (api/scripts/assist.py) and re-read on refine by MAX_KEPT_CHARS
# (webapp-frontend/routes/intake.js). If either of the last two is SMALLER than
# the first, a document is accepted and then quietly cut: the plan is built from
# part of it, or the first plan sees all of it and every refine after it does
# not, and nothing anywhere says so. That is exactly the silent failure the
# refusal was added to replace, so it is pinned here rather than left to
# whoever next tunes one of the numbers.
#
# No model calls, no network: this reads the three source files.

set -u
cd "$(dirname "$0")/../.."

num () { grep -oE "$2" "$1" | head -1 | grep -oE '[0-9]+'; }

PLAN=$(num api/routes/assist.js            "MAX_PLAN_CHARS \|\| '[0-9]+'")
DOC=$(num  api/scripts/assist.py           "AZURE_OPENAI_PLAN_DOC_CHARS', '[0-9]+'")
KEPT=$(num webapp-frontend/routes/intake.js "MAX_KEPT_CHARS = [0-9]+")

echo "MAX_PLAN_CHARS (refused above)   ${PLAN:-?}"
echo "DOC_BUDGET     (prompt carries)  ${DOC:-?}"
echo "MAX_KEPT_CHARS (refine re-reads) ${KEPT:-?}"

fail=0
for v in "$PLAN" "$DOC" "$KEPT"; do
  if [ -z "$v" ]; then echo "✗ could not read one of the limits"; exit 1; fi
done
if [ "$DOC" -lt "$PLAN" ]; then
  echo "✗ DOC_BUDGET ($DOC) is below MAX_PLAN_CHARS ($PLAN): a document would be accepted and then clipped"
  fail=1
fi
if [ "$KEPT" -lt "$PLAN" ]; then
  echo "✗ MAX_KEPT_CHARS ($KEPT) is below MAX_PLAN_CHARS ($PLAN): refine would work from a truncated copy"
  fail=1
fi
if [ "$fail" -eq 0 ]; then echo "✓ the three limits agree"; fi
exit $fail
