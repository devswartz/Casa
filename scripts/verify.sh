#!/usr/bin/env bash
# Phase-zero verification. Run ON CT117. Exercises the live API over localhost
# (the published port is firewalled to cloudflared + localhost).
#
# Deliberately performs NO state-changing call against the house: it proves the
# deny and step-up paths, which are the ones that matter, and never unlocks a
# door to prove the allow path.
set -uo pipefail
BASE=http://127.0.0.1:3200
PASS=0; FAIL=0

chk() { # chk <name> <expected> <actual>
  if [ "$2" = "$3" ]; then printf '  \033[32mPASS\033[0m %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf '  \033[31mFAIL\033[0m %-58s expected %s, got %s\n' "$1" "$2" "$3"; FAIL=$((FAIL+1)); fi
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
body() { curl -s "$@"; }

mint() { docker compose -f /opt/casa/docker-compose.yml exec -T api node dist/mint.js "$@" | tr -d '\r\n'; }

echo "== tokens =="
DEVON=$(mint devon)
VIDA=$(mint vida)
DEVON_SU=$(mint devon --stepup)
[ -n "$DEVON" ] && [ -n "$VIDA" ] || { echo "could not mint dev tokens"; exit 1; }
echo "  minted devon, vida, devon+stepup"

echo "== health and auth =="
chk "healthz is up"                      200 "$(code $BASE/healthz)"
chk "no token is rejected"               401 "$(code $BASE/api/v1/me)"
chk "garbage token is rejected"          401 "$(code -H 'Authorization: Bearer nonsense' $BASE/api/v1/me)"

echo "== identity =="
chk "devon is admin"                     admin  "$(body -H "Authorization: Bearer $DEVON" $BASE/api/v1/me | sed -n 's/.*"role":"\([^"]*\)".*/\1/p')"
chk "vida is member"                     member "$(body -H "Authorization: Bearer $VIDA"  $BASE/api/v1/me | sed -n 's/.*"role":"\([^"]*\)".*/\1/p')"

echo "== the garage, which is the whole point =="
chk "vida cannot read the garage"        404 "$(code -H "Authorization: Bearer $VIDA" $BASE/api/v1/states/cover.garage_door)"
chk "vida cannot open the garage"        404 "$(code -X POST -H "Authorization: Bearer $VIDA" -H 'Content-Type: application/json' -d '{"entity_id":"cover.garage_door","service":"open_cover"}' $BASE/api/v1/action)"
chk "devon CAN see the garage"           200 "$(code -H "Authorization: Bearer $DEVON" $BASE/api/v1/states/cover.garage_door)"

echo "== finance and admin surfaces =="
chk "vida cannot read the audit log"     404 "$(code -H "Authorization: Bearer $VIDA" $BASE/api/v1/audit)"
chk "vida cannot read the policy"        404 "$(code -H "Authorization: Bearer $VIDA" $BASE/api/v1/policy)"
chk "devon can read the audit log"       200 "$(code -H "Authorization: Bearer $DEVON" $BASE/api/v1/audit)"

echo "== step-up on locks (no door is actually operated) =="
chk "devon without assertion: 403"       403 "$(code -X POST -H "Authorization: Bearer $DEVON" -H 'Content-Type: application/json' -d '{"entity_id":"lock.front_door","service":"unlock"}' $BASE/api/v1/action)"
chk "   ...and the reason is step-up"    step_up_required "$(body -X POST -H "Authorization: Bearer $DEVON" -H 'Content-Type: application/json' -d '{"entity_id":"lock.front_door","service":"unlock"}' $BASE/api/v1/action | sed -n 's/.*"error":"\([^"]*\)".*/\1/p')"
chk "vida without assertion: 403 too"    403 "$(code -X POST -H "Authorization: Bearer $VIDA" -H 'Content-Type: application/json' -d '{"entity_id":"lock.front_door","service":"unlock"}' $BASE/api/v1/action)"

echo "== telemetry stays with admin =="
chk "vida cannot see CT117's own CPU"    404 "$(code -H "Authorization: Bearer $VIDA" $BASE/api/v1/states/sensor.app_cpu_usage)"
chk "devon can"                          200 "$(code -H "Authorization: Bearer $DEVON" $BASE/api/v1/states/sensor.app_cpu_usage)"

echo "== stream filtering =="
V=$(body -H "Authorization: Bearer $VIDA"  $BASE/api/v1/me | sed -n 's/.*"visible_entities":\([0-9]*\).*/\1/p')
D=$(body -H "Authorization: Bearer $DEVON" $BASE/api/v1/me | sed -n 's/.*"visible_entities":\([0-9]*\).*/\1/p')
echo "  devon sees $D entities, vida sees $V"
[ -n "$V" ] && [ -n "$D" ] && [ "$V" -lt "$D" ] && chk "vida's view is a strict subset" yes yes || chk "vida's view is a strict subset" yes no

echo "== audit log is append-only, enforced by sqlite =="
UPD=$(sqlite3 /opt/casa/data/casa.db "UPDATE audit SET user='tampered' WHERE id=(SELECT MAX(id) FROM audit);" 2>&1 | head -1)
case "$UPD" in *append-only*) chk "UPDATE is refused" refused refused;; *) chk "UPDATE is refused" refused "${UPD:-silently-allowed}";; esac
DEL=$(sqlite3 /opt/casa/data/casa.db "DELETE FROM audit WHERE id=(SELECT MAX(id) FROM audit);" 2>&1 | head -1)
case "$DEL" in *append-only*) chk "DELETE is refused" refused refused;; *) chk "DELETE is refused" refused "${DEL:-silently-allowed}";; esac
DENIES=$(sqlite3 /opt/casa/data/casa.db "SELECT COUNT(*) FROM audit WHERE decision='deny';")
STEPUPS=$(sqlite3 /opt/casa/data/casa.db "SELECT COUNT(*) FROM audit WHERE decision='stepup-required';")
echo "  audit rows: $DENIES denials, $STEPUPS step-up challenges recorded"
[ "$DENIES" -gt 0 ] && chk "denials are logged" yes yes || chk "denials are logged" yes no
[ "$STEPUPS" -gt 0 ] && chk "step-ups are logged" yes yes || chk "step-ups are logged" yes no

echo
echo "  $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] || exit 1
