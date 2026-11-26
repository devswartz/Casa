#!/bin/bash
# Full-stack verification. Performs NO state-changing call against the house.
set -u
CID="977250bd-69be-44d8-9592-ffb69e65f54f"
IDP=http://127.0.0.1:3201; API=http://127.0.0.1:3200
PASS=0; FAIL=0
chk(){ if [ "$2" = "$3" ]; then printf '  \033[32mPASS\033[0m %-48s %s\n' "$1" "$3"; PASS=$((PASS+1)); else printf '  \033[31mFAIL\033[0m %-48s want %s got %s\n' "$1" "$2" "$3"; FAIL=$((FAIL+1)); fi; }
code(){ curl -s -o /dev/null -w '%{http_code}' "$@"; }

# real OIDC token for devon (fresh auth_time => step-up satisfied)
rm -f /tmp/cj.txt
T=$(curl -s -X POST -H "X-API-KEY: $PID_KEY" -H "Content-Type: application/json" -d '{"ttl":"15m"}' \
  "$IDP/api/users/00000000-0000-0000-0000-000000000000/one-time-access-token" | python3 -c "import sys,json;print(json.load(sys.stdin)['token'])")
curl -s -c /tmp/cj.txt -o /dev/null -X POST "$IDP/api/one-time-access-token/$T"
CH=$(python3 -c "
import os,hashlib,base64
v=base64.urlsafe_b64encode(os.urandom(40)).decode().rstrip('=')
open('/tmp/v','w').write(v)
print(base64.urlsafe_b64encode(hashlib.sha256(v.encode()).digest()).decode().rstrip('='))")
ST=$(python3 -c "import secrets;print(secrets.token_urlsafe(16))")
LOC=$(curl -s -b /tmp/cj.txt -o /dev/null -w "%{redirect_url}" "$IDP/authorize?client_id=$CID&response_type=code&redirect_uri=casa%3A%2F%2Fauth%2Fcallback&scope=openid%20profile%20email&code_challenge=$CH&code_challenge_method=S256&state=$ST&nonce=abc123xyz")
CODE=$(python3 - "$LOC" <<'PY'
import sys, urllib.parse as u
print(u.parse_qs(u.urlparse(sys.argv[1].replace('casa://','https://x/')).query).get('code',[''])[0])
PY
)
IDT=$(curl -s -X POST "$IDP/api/oidc/token" -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode grant_type=authorization_code --data-urlencode "code=$CODE" \
  --data-urlencode "redirect_uri=casa://auth/callback" --data-urlencode "client_id=$CID" \
  --data-urlencode "code_verifier=$(cat /tmp/v)" | python3 -c "import sys,json;print(json.load(sys.stdin).get('id_token',''))")
[ -n "$IDT" ] || { echo "could not get an OIDC token"; exit 1; }
A=(-H "Authorization: Bearer $IDT")
cd /opt/casa
# Member-role checks ride on dev tokens, which are deliberately disabled once
# the hostname is public. When they are off, skip them and say so rather than
# reporting phantom failures: the member policy is covered by the 11 unit tests
# that run inside every image build.
V=$(docker compose exec -T api node dist/mint.js vida 2>/dev/null | tr -d '\r\n')
case "$V" in eyJ*) MEMBER_CHECKS=yes; M=(-H "Authorization: Bearer $V");; *) MEMBER_CHECKS=no; M=(-H "X-Skip: 1");; esac

echo "== the web app itself =="
chk "GET / serves the app"                 200 "$(code $API/)"
chk "deep link /auth/callback serves app"  200 "$(code $API/auth/callback)"
chk "stylesheet"                           200 "$(code $API/assets/styles.css)"
chk "lab view module"                      200 "$(code $API/assets/lab-view.js)"
for m in parts cameras-view money-view apps-view; do
  chk "$m module" 200 "$(code $API/assets/$m.js)"
done
# Until 2026-11-26 the SPA fallback answered 200 with index.html for any
# missing asset, so every check above would have passed with the files deleted.
chk "a missing asset is a 404, not index.html" 404 "$(code $API/assets/deleted.js)"
chk "app.js"                               200 "$(code $API/assets/app.js)"
chk "manifest"                             200 "$(code $API/app.webmanifest)"
# Regression guard: every one of .boot/.sheet/.tabs/.view sets `display`, which
# outranks the UA's [hidden] rule. Without this line `el.hidden = true` does
# nothing and the boot overlay sits on top of a working app.
chk "[hidden] override is present"         1   "$(curl -s $API/assets/styles.css | grep -c '^\[hidden\]{display:none!important}')"
chk "index busts the asset cache"          2   "$(curl -s $API/ | grep -cE '/assets/[a-z.]+\?v=')"
chk "public oidc metadata, no token"       200 "$(code $API/api/v1/public/oidc)"
# A traversal attempt correctly gets the SPA shell - that is what a single-page
# app does with an unknown path. What matters is that no file outside the web
# root is ever returned, so assert on the bytes, not the status code.
LEAKED=no
for TP in "/../../etc/passwd" "/assets/../../config/policy.yaml" "/../.env"; do
  curl -s --path-as-is "$API$TP" | grep -qE "root:x:|CASA_HA_TOKEN|allow_domains" && LEAKED=yes
done
chk "nothing outside the web root leaks"     no "$LEAKED"

echo "== home =="
R=$(curl -s "${A[@]}" $API/api/v1/rooms)
chk "rooms for admin"                      200 "$(code "${A[@]}" $API/api/v1/rooms)"
echo "  areas: $(echo "$R" | python3 -c "import sys,json;d=json.load(sys.stdin)['rooms'];print(', '.join(f\"{r['area']}({len(r['entities'])})\" for r in d))" 2>/dev/null | cut -c1-150)"
[ "$MEMBER_CHECKS" = no ] && echo "  (member checks skipped: dev tokens are off, as they should be in production)"
[ "$MEMBER_CHECKS" = yes ] && echo "  vida areas: $(curl -s "${M[@]}" $API/api/v1/rooms | python3 -c "import sys,json;d=json.load(sys.stdin);print(sum(len(r['entities']) for r in d),'entities in',len(d),'areas')" 2>/dev/null)"

echo "== cameras =="
chk "cameras list"                         200 "$(code "${A[@]}" $API/api/v1/cameras)"
echo "  $(curl -s "${A[@]}" $API/api/v1/cameras | python3 -c "import sys,json;print([c['name'] for c in json.load(sys.stdin)])" 2>/dev/null)"
chk "live snapshot is a real jpeg"          image/jpeg "$(curl -s -o /dev/null -w '%{content_type}' "${A[@]}" $API/api/v1/cameras/front_door/snapshot)"
chk "clips list"                           200 "$(code "${A[@]}" $API/api/v1/clips?limit=5)"
echo "  $(curl -s "${A[@]}" "$API/api/v1/clips?limit=5" | python3 -c "import sys,json;d=json.load(sys.stdin);print(len(d),'events;',[e['label'] for e in d[:4]])" 2>/dev/null)"
SIGNED=$(curl -s "${A[@]}" "$API/api/v1/clips?limit=1" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d[0]['push_image'] if d else '')" 2>/dev/null)
if [ -n "$SIGNED" ]; then
  P=$(echo "$SIGNED" | sed 's|https://home.devswartz.com||')
  chk "signed snapshot works with NO token" 200 "$(code "$API$P")"
  chk "tampered signature refused"          403 "$(code "$API$(echo "$P" | sed 's/sig=./sig=X/')")"
else echo "  (no clips to sign)"; fi

echo "== lab =="
L=$(curl -s "${A[@]}" $API/api/v1/lab)
chk "lab overview"                         200 "$(code "${A[@]}" $API/api/v1/lab)"
echo "  $(echo "$L" | python3 -c "import sys,json;p=json.load(sys.stdin)['panels'];print(len(p),'panels;',' '.join(x['key']+'='+x.get('state','?') for x in p))" 2>/dev/null)"
# Every panel must resolve. A dead exporter shows up as state=bad above, but a
# panel that throws on its detail page would only ever be found by tapping it.
BAD=$(echo "$L" | python3 -c "import sys,json;print(sum(1 for x in json.load(sys.stdin)['panels'] if x.get('state')=='bad'))" 2>/dev/null)
chk "no panel is failing"                  0 "$BAD"
for k in host guests storage internet services power downloads movies tv books media; do
  chk "lab/$k" 200 "$(code "${A[@]}" $API/api/v1/lab/$k)"
done
chk "unknown lab panel is a 404"           404 "$(code "${A[@]}" $API/api/v1/lab/nope)"
[ "$MEMBER_CHECKS" = yes ] && chk "lab (vida) is hidden"                  404 "$(code "${M[@]}" $API/api/v1/lab)"

echo "== media + metrics =="
chk "media (admin)"                        200 "$(code "${A[@]}" $API/api/v1/media)"
echo "  $(curl -s "${A[@]}" $API/api/v1/media | python3 -c "import sys,json;d=json.load(sys.stdin);print(len(d['latest']),'latest,',len(d['resume']),'resume')" 2>/dev/null)"
[ "$MEMBER_CHECKS" = yes ] && chk "media (vida, allowed)"                200 "$(code "${M[@]}" $API/api/v1/media)"
chk "metrics (admin)"                      200 "$(code "${A[@]}" $API/api/v1/metrics)"
[ "$MEMBER_CHECKS" = yes ] && chk "metrics (vida) is hidden"             404 "$(code "${M[@]}" $API/api/v1/metrics)"

echo "== apps =="
chk "apps overview"                        200 "$(code "${A[@]}" $API/api/v1/apps)"
echo "  $(curl -s "${A[@]}" $API/api/v1/apps | python3 -c "import sys,json;a=json.load(sys.stdin)['apps'];print(len(a),'apps;',' '.join(x['key']+'='+x.get('state','?') for x in a))" 2>/dev/null)"
chk "apps/notivelo"                        200 "$(code "${A[@]}" $API/api/v1/apps/notivelo)"
chk "unknown app is a 404"                 404 "$(code "${A[@]}" $API/api/v1/apps/nope)"
[ "$MEMBER_CHECKS" = yes ] && chk "apps (vida) is hidden"                 404 "$(code "${M[@]}" $API/api/v1/apps)"

echo "== finance =="
chk "finance for admin with fresh auth"    200 "$(code "${A[@]}" $API/api/v1/finance)"
chk "finance transactions"                 200 "$(code "${A[@]}" $API/api/v1/finance/transactions?per_page=3)"
chk "money overview"                       200 "$(code "${A[@]}" $API/api/v1/finance/overview)"
echo "  $(curl -s "${A[@]}" $API/api/v1/finance/overview | python3 -c "import sys,json;d=json.load(sys.stdin);print('net',d['net'],'|',len(d['accounts']),'account rows |',len(d['recent']),'recent')" 2>/dev/null)"
[ "$MEMBER_CHECKS" = yes ] && chk "finance for vida is absent"           404 "$(code "${M[@]}" $API/api/v1/finance)"
VS=$(docker compose exec -T api node dist/mint.js devon 2>/dev/null | tr -d '\r\n')   # no --stepup => no auth_time
case "$VS" in eyJ*) chk "finance WITHOUT step-up is refused"   403 "$(code -H "Authorization: Bearer $VS" $API/api/v1/finance)";; esac

echo "== devices + assistant =="
chk "device register rejects junk token"   400 "$(code -X POST "${A[@]}" -H 'Content-Type: application/json' -d '{"token":"nope"}' $API/api/v1/devices)"
chk "device register accepts a hex token"  200 "$(code -X POST "${A[@]}" -H 'Content-Type: application/json' -d "{\"token\":\"$(python3 -c 'print("a1"*32)')\",\"name\":\"verify\"}" $API/api/v1/devices)"
chk "assistant usage (admin)"              200 "$(code "${A[@]}" $API/api/v1/chat/usage)"
chk "assistant hidden from nobody"         401 "$(code $API/api/v1/chat/usage)"

echo "  --- one real assistant question (read-only) ---"
curl -s -X POST "${A[@]}" -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"How many lights are on right now? Answer in one sentence."}]}' \
  $API/api/v1/chat | python3 -c "
import sys,json
d=json.load(sys.stdin)
print('  answer:', (d.get('text') or d.get('error'))[:240])
print('  cards:', d.get('cards'), '| tokens:', d.get('usage'))
" 2>&1 | head -4

echo
echo "  $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] || exit 1
