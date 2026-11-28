#!/bin/bash
# Drives the WHOLE server-side sign-in the way a browser does: get an IdP
# session, hit /auth/login, follow every redirect with one cookie jar, and end
# up holding casa_sid. Writes the jar to /tmp/casa_jar.txt.
set -u

# The admin's IdP subject lives in config/users.yaml, which is not committed:
# this repo is public and a subject claim identifies a real person. Taken from
# the file the app itself reads, so the two can never disagree.
CFG=${CASA_CONFIG_DIR:-$(cd "$(dirname "$0")/../config" && pwd)}
ADMIN_SUB=$(sed -n 's/^ *sub: *//p' "$CFG/users.yaml" 2>/dev/null | grep -v '^null$' | head -1)
[ -n "${ADMIN_SUB:-}" ] || { echo "no admin sub in $CFG/users.yaml" >&2; exit 1; }
IDP=https://id.devswartz.com
APP=https://home.devswartz.com
JAR=/tmp/casa_jar.txt
rm -f $JAR

# 1. an IdP session for devon, without a human tapping a passkey
T=$(curl -s -X POST -H "X-API-KEY: $PID_KEY" -H "Content-Type: application/json" -d "{\"ttl\":\"15m\"}" \
  "$IDP/api/users/$ADMIN_SUB/one-time-access-token" \
  | python3 -c "import sys,json;print(json.load(sys.stdin)[\"token\"])")
curl -s -c $JAR -o /dev/null -X POST "$IDP/api/one-time-access-token/$T"

# 2. the app starts the flow; follow it all the way back
curl -s -b $JAR -c $JAR -L -o /tmp/cookie_login.out -w "final=%{url_effective} code=%{http_code}\n" \
  "$APP/auth/login?next=%2F%23lab"

echo "--- cookies held ---"
grep -c casa_sid $JAR >/dev/null && grep casa_sid $JAR | awk "{print \$6, substr(\$7,1,12)\"…\"}"
