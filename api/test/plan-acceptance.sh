#!/bin/bash
# What the document planner accepts, and what it refuses.
#
# The planner used to ask "is this a system design document?", so it turned down
# anything informal — a page about the original Pong came back with a lecture
# about how it "does not present a system design, architecture, or data flows".
# It now asks whether two or more things in the text ACT ON each other, which
# admits Pong, a business process and a recipe, and still turns down a list.
#
# Both directions matter: loosening it the first time made it draw a CV, which
# is why the refusals are tested as carefully as the acceptances.
#
# Real model calls — this bills the subscription. Needs the API's .env and `az`
# on PATH (DefaultAzureCredential shells out to it).
#
# Without them every call fails, the planner returns no diagrams, and that reads
# as "REFUSED" — three green cases turn red for a reason that has nothing to do
# with the prompt. So check first and say which it is.

if [ -z "$AZURE_OPENAI_ENDPOINT" ]; then
  echo "AZURE_OPENAI_ENDPOINT is not set — source the API's .env first." >&2
  echo "Without it the model calls fail and every DRAW case looks like a refusal." >&2
  exit 2
fi
if ! command -v az > /dev/null 2>&1; then
  echo "az is not on PATH — DefaultAzureCredential shells out to it." >&2
  exit 2
fi
#
#   ./test/plan-acceptance.sh            # from api/
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE/.." || exit 2
PY="${PYTHON:-python3}"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0

run() {
  local name="$1" file="$2" expect="$3"
  "$PY" -c "import json,sys;json.dump({'text':open(sys.argv[1]).read()},open(sys.argv[2],'w'))" \
        "$HERE/fixtures/$file" "$TMP/req.json" || { echo "  ✗ $name — fixture unreadable"; fail=$((fail+1)); return; }
  local out n summary
  out=$(timeout 420 "$PY" scripts/assist.py --mode project-plan --input-file "$TMP/req.json" 2>/dev/null \
        | "$PY" -c "
import json,sys
try: r=(json.load(sys.stdin).get('result') or {})
except Exception: print('ERR the planner returned nothing usable'); raise SystemExit
print(len(r.get('diagrams') or []), (r.get('summary') or '').replace(chr(10),' ')[:88])
")
  n=${out%% *}; summary=${out#* }
  if [ "$expect" = draw ]; then
    if [ "${n:-0}" -ge 1 ] 2>/dev/null
      then echo "  ✓ $name — $n diagrams"; pass=$((pass+1))
      else echo "  ✗ $name — REFUSED, should have drawn: $summary"; fail=$((fail+1)); fi
  else
    if [ "$n" = 0 ]
      then echo "  ✓ $name — refused: $summary"; pass=$((pass+1))
      else echo "  ✗ $name — $n diagrams, should have refused"; fail=$((fail+1)); fi
  fi
}

echo "— things with parts that act on each other: DRAW —"
run "a real design document"      sdd.md      draw
run "Pong, informal, no software" pong.txt    draw
run "a recipe, a process"         recipe.txt  draw
echo "— lists, where nothing acts on anything: REFUSE —"
run "a CV"                        cv.txt      no
run "an invoice"                  invoice.txt no
echo
echo "=== $pass passed, $fail failed ==="
exit "$fail"
