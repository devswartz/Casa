#!/usr/bin/env bash
# Phase-zero verification. Run ON CT117. Exercises the live API over localhost
# (the published port is firewalled to cloudflared + localhost).
#
# SUPERSEDED by scripts/verify_full.sh, which drives a real OIDC flow. This one
# needs CASA_DEV_SECRET and so fails by design now that dev tokens are off.
#
# Performs NO state-changing call against the house: it proves the deny and
# step-up paths, which are the ones that matter. That claim was FALSE between
# 2026-11-27 and 2026-11-28 — see the step-up section below.
set -uo pipefail
BASE=http://127.0.0.1:3200
PASS=0; FAIL=0

# The entity ids live in config/critical.yaml, which is not committed: this
# repo is public and those ids are the security-relevant surface of one
# particular house. config/critical.example.yaml is the committed stand-in.
CFG=${CASA_CONFIG_DIR:-$(cd "$(dirname "$0")/../config" && pwd)}
CRIT=$CFG/critical.yaml; [ -f "$CRIT" ] || CRIT=$CFG/critical.example.yaml
crit()  { sed -n "s/^$1: *//p" "$CRIT" | head -1; }
critn() { awk -v k="$1:" '$0==k{f=1;next} f&&/^[[:space:]]*-[[:space:]]/{sub(/^[[:space:]]*-[[:space:]]*/,"");print;next} f&&/^[^[:space:]]/{f=0}' "$CRIT" | sed -n "$2p"; }

GARAGE=$(crit garage); RACK=$(crit rack_power); LOCK=$(critn locks 1)
INFRA=$(critn infra 1)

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
chk "vida cannot read the garage"        404 "$(code -H "Authorization: Bearer $VIDA" $BASE/api/v1/states/$GARAGE)"
chk "vida cannot open the garage"        404 "$(code -X POST -H "Authorization: Bearer $VIDA" -H 'Content-Type: application/json' -d '{"entity_id":"$GARAGE","service":"open_cover"}' $BASE/api/v1/action)"
chk "devon CAN see the garage"           200 "$(code -H "Authorization: Bearer $DEVON" $BASE/api/v1/states/$GARAGE)"

echo "== finance and admin surfaces =="
chk "vida cannot read the audit log"     404 "$(code -H "Authorization: Bearer $VIDA" $BASE/api/v1/audit)"
chk "vida cannot read the policy"        404 "$(code -H "Authorization: Bearer $VIDA" $BASE/api/v1/policy)"
chk "devon can read the audit log"       200 "$(code -H "Authorization: Bearer $DEVON" $BASE/api/v1/audit)"

# ---------------------------------------------------------------------------
# This section used to POST lock/unlock three times, to prove that a write
# without a fresh assertion is refused. It was safe ONLY because the doors sat
# in `stepup` and the call died at 403 before reaching Home Assistant.
#
# The doors came OUT of stepup on 2026-11-27. From that moment these three
# lines were a live unlock of the real front door, waiting for someone to
# re-enable dev tokens — which is exactly how a door got opened for 15 seconds
# on 2026-11-25. Dropping a gate has consumers; this script was one.
#
# The property is now proven by reading the flag the UI keys off, which needs
# no service call at all. A verification script must contain no lock, garage or
# alarm service call, ever — not even one it expects to be refused.
echo "== step-up still gates the one thing it gates (no service call made) =="
chk "rack power is flagged for a passkey" true "$(body -H "Authorization: Bearer $DEVON" $BASE/api/v1/states/$RACK | sed -n 's/.*"step_up_required":\([a-z]*\).*/\1/p')"
chk "the doors are NOT flagged"           false "$(body -H "Authorization: Bearer $DEVON" $BASE/api/v1/states/$LOCK | sed -n 's/.*"step_up_required":\([a-z]*\).*/\1/p')"
chk "vida cannot see rack power"          404 "$(code -H "Authorization: Bearer $VIDA" $BASE/api/v1/states/$RACK)"

echo "== telemetry stays with admin =="
chk "vida cannot see infra telemetry"    404 "$(code -H "Authorization: Bearer $VIDA" $BASE/api/v1/states/$INFRA)"
chk "devon can"                          200 "$(code -H "Authorization: Bearer $DEVON" $BASE/api/v1/states/$INFRA)"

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
