#!/bin/bash
# Full-stack verification. Performs NO state-changing call against the house.
set -u

# The admin's IdP subject lives in config/users.yaml, which is not committed:
# this repo is public and a subject claim identifies a real person. Taken from
# the file the app itself reads, so the two can never disagree.
CFG=${CASA_CONFIG_DIR:-$(cd "$(dirname "$0")/../config" && pwd)}
ADMIN_SUB=$(sed -n 's/^ *sub: *//p' "$CFG/users.yaml" 2>/dev/null | grep -v '^null$' | head -1)
[ -n "${ADMIN_SUB:-}" ] || { echo "no admin sub in $CFG/users.yaml" >&2; exit 1; }
CRIT=$CFG/critical.yaml; [ -f "$CRIT" ] || CRIT=$CFG/critical.example.yaml
cget() { sed -n "s/^$1: *//p" "$CRIT" | head -1; }
clist() { awk -v k="$1:" '$0==k{f=1;next} f&&/^[[:space:]]*-[[:space:]]/{sub(/^[[:space:]]*-[[:space:]]*/,"");print;next} f&&/^[^[:space:]]/{f=0}' "$CRIT"; }
RACK=$(cget rack_power)
AGENT_SCRIPT=$(cget agent_script)
CLIMATE=$(cget climate)
NO_DETAIL=$(cget no_detail_page)
VAC1=$(clist vacuums | sed -n 1p)
VAC2=$(clist vacuums | sed -n 2p)
CID="977250bd-69be-44d8-9592-ffb69e65f54f"
IDP=http://127.0.0.1:3201; API=http://127.0.0.1:3200
PASS=0; FAIL=0
chk(){ if [ "$2" = "$3" ]; then printf '  \033[32mPASS\033[0m %-48s %s\n' "$1" "$3"; PASS=$((PASS+1)); else printf '  \033[31mFAIL\033[0m %-48s want %s got %s\n' "$1" "$2" "$3"; FAIL=$((FAIL+1)); fi; }
code(){ curl -s -o /dev/null -w '%{http_code}' "$@"; }

# real OIDC token for devon (fresh auth_time => step-up satisfied)
rm -f /tmp/cj.txt
T=$(curl -s -X POST -H "X-API-KEY: $PID_KEY" -H "Content-Type: application/json" -d '{"ttl":"15m"}' \
  "$IDP/api/users/$ADMIN_SUB/one-time-access-token" | python3 -c "import sys,json;print(json.load(sys.stdin)['token'])")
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
# /auth/callback is a SERVER route now, not an SPA deep link: the code
# exchange happens here so the browser never holds a token. Hit bare, it must
# refuse cleanly rather than crash or hand out a session.
chk "/auth/callback without a flow refuses" 400 "$(code $API/auth/callback)"
chk "/auth/login redirects to the IdP"      302 "$(code $API/auth/login)"
chk "a forged session cookie is rejected"   401 "$(code -H 'Cookie: casa_sid=forgedvaluethatisnotreal' $API/api/v1/me)"
chk "deep link into a tab still serves app" 200 "$(code $API/some/deep/link)"
chk "stylesheet"                           200 "$(code $API/assets/styles.css)"
chk "lab view module"                      200 "$(code $API/assets/lab-view.js)"
# icons.js is the whole glyph table and places.js the place vocabulary; a 404
# on either empties every icon in the app, which no other check would notice.
for m in parts cameras-view money-view apps-view thing-view icons places; do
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
# Every stylesheet and script index.html names must carry the stamp. Counted
# as "unstamped = 0" plus a floor, rather than an exact total, because the
# total changes whenever a page brings its own stylesheet (desktop.css did).
chk "index busts the asset cache"          0   "$(curl -s $API/ | grep -E '(href|src)="/assets/[a-z.]+(\?|")' | grep -vc '?v=')"
chk "index links its stamped assets"       yes "$([ "$(curl -s $API/ | grep -cE '/assets/[a-z.]+\?v=')" -ge 3 ] && echo yes || echo no)"
# The installable app. The worker is registered as /sw.js?v=<the same hash>, so
# a deploy that did not stamp shell.js would leave installed copies on old code.
chk "service worker"                       200 "$(code $API/sw.js)"
chk "offline page"                         200 "$(code $API/offline.html)"
chk "the worker URL carries the asset hash" yes "$(V=$(curl -s $API/ | grep -oE 'app\.js\?v=[0-9a-f]+' | cut -d= -f2); curl -s "$API/assets/shell.js?v=$V" | grep -qE "sw\.js\?v=$V" && echo yes || echo no)"
# The version is a hash of the assets, stamped at build time. It used to be a
# number bumped by hand, and the live camera view shipped behind a stale one —
# Cloudflare hands browsers max-age=14400 whatever the origin says, so a
# changed file behind an unchanged ?v= is invisible for four hours. A version
# that still looks like the old hand-written counter means the stamp did not run.
chk "the asset version is a content hash"  yes "$(curl -s $API/ | grep -oE '\?v=[0-9a-f]+' | head -1 | grep -qE '\?v=[0-9a-f]{8}' && echo yes || echo no)"
chk "every module import carries it too"   yes "$(V=$(curl -s $API/ | grep -oE 'app\.js\?v=[0-9a-f]+' | cut -d= -f2); curl -s "$API/assets/app.js?v=$V" | grep -qE "cameras-view\.js\?v=$V" && echo yes || echo no)"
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

echo "== a thing's own page =="
# The page behind a tile. Read-only here: every control it draws goes back out
# through /api/v1/action, and this script performs no call against the house.
for E in "$VAC1" "$VAC2" "$CLIMATE"; do
  chk "thing/$E" 200 "$(code "${A[@]}" $API/api/v1/thing/$E)"
done
echo "  $(curl -s "${A[@]}" $API/api/v1/thing/$VAC2 | python3 -c "
import sys,json
d=json.load(sys.stdin)
print(d['name'],'|',d['headline'],'| rooms:',', '.join(f\"{r['name']}{'' if r['on_map'] else ' (off-map)'}\" for r in d['rooms']) or d['rooms_note'])" 2>/dev/null)"
# Rooms are the point of the page: a mapping that has gone missing, or a map
# the robot no longer has, both end as a button that silently does nothing.
for E in "$VAC1" "$VAC2"; do
  chk "$E has usable rooms" ok "$(curl -s "${A[@]}" $API/api/v1/thing/$E | python3 -c "
import sys,json
d=json.load(sys.stdin)
r=d['rooms']
print('ok' if r and all(x['on_map'] for x in r) else 'none' if not r else 'off-map')" 2>/dev/null)"
done
# A lamp has nothing more to say than on/off, and an invented entity must not
# confirm itself by answering differently from one that is merely not shown.
chk "a light has no detail page"           404 "$(code "${A[@]}" $API/api/v1/thing/$NO_DETAIL)"
chk "an unknown entity is a 404"           404 "$(code "${A[@]}" $API/api/v1/thing/vacuum.nope)"

echo "== cameras =="
chk "cameras list"                         200 "$(code "${A[@]}" $API/api/v1/cameras)"
echo "  $(curl -s "${A[@]}" $API/api/v1/cameras | python3 -c "import sys,json;print([c['name'] for c in json.load(sys.stdin)])" 2>/dev/null)"
chk "live snapshot is a real jpeg"          image/jpeg "$(curl -s -o /dev/null -w '%{content_type}' "${A[@]}" $API/api/v1/cameras/front_door/snapshot)"
chk "clips list"                           200 "$(code "${A[@]}" $API/api/v1/clips?limit=5)"
echo "  $(curl -s "${A[@]}" "$API/api/v1/clips?limit=5" | python3 -c "import sys,json;d=json.load(sys.stdin);print(len(d),'events;',[e['label'] for e in d[:4]])" 2>/dev/null)"
SIGNED=$(curl -s "${A[@]}" "$API/api/v1/clips?limit=1" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d[0]['push_image'] if d else '')" 2>/dev/null)
# The live picture. A signed, endless MJPEG stream: proved by reading the
# content type and a couple of frames, then hanging up — never by letting it
# run, which would keep Frigate encoding for a script.
LIVE=$(curl -s "${A[@]}" $API/api/v1/cameras | python3 -c "
import sys,json
d=json.load(sys.stdin)
print(d[0]['live'] if d and d[0].get('live') else '')" 2>/dev/null)
if [ -n "$LIVE" ]; then
  chk "live stream is multipart MJPEG, unauthenticated" "multipart/x-mixed-replace;boundary=frame" \
    "$(curl -s -o /dev/null --max-time 4 -w '%{content_type}' "$API$LIVE&fps=2&h=480")"
  chk "live bytes actually arrive"            yes \
    "$(B=$(curl -s --max-time 4 "$API$LIVE&fps=2&h=480" | wc -c); [ "$B" -gt 20000 ] && echo yes || echo "only $B")"
  chk "a tampered live signature is refused"  403 \
    "$(code --max-time 4 "$API$(echo "$LIVE" | sed 's/sig=/sig=Z/')")"
else echo "  (no live URL offered)"; fi

if [ -n "$SIGNED" ]; then
  P=$(echo "$SIGNED" | sed 's|https://home.devswartz.com||')
  chk "signed snapshot works with NO token" 200 "$(code "$API$P")"
  # NOT `s/sig=./sig=X/`: a base64url signature can itself start with X, and
  # then the "tampered" URL is the original one and the check fails for no
  # reason, about one run in sixty-four. Prepending always changes it.
  chk "tampered signature refused"          403 "$(code "$API$(echo "$P" | sed 's/sig=/sig=Z/')")"
else echo "  (no clips to sign)"; fi

echo "== older recordings =="
# The clip archive on the DAS (months) and the continuous recording Frigate
# still holds (about two days). Both are cookie-authenticated, not signed: a
# same-origin <video> sends the session cookie, and an HLS playlist's segment
# URIs are relative, so a signature in the query string could not survive them.
A1=$(curl -s "${A[@]}" $API/api/v1/archive)
chk "archive index"                        200 "$(code "${A[@]}" $API/api/v1/archive)"
echo "  $(echo "$A1" | python3 -c "
import sys,json
for c in json.load(sys.stdin):
    d=c['days']
    print(f\" {c['camera']}: {len(d)} days, {sum(x['clips'] for x in d)} clips, {d[-1]['day'] if d else '-'} .. {d[0]['day'] if d else '-'}\")" 2>/dev/null)"
DAY=$(echo "$A1" | python3 -c "
import sys,json
a=[c for c in json.load(sys.stdin) if c['camera']=='front_door']
print(a[0]['days'][1]['day'] if a and len(a[0]['days'])>1 else '')" 2>/dev/null)
if [ -n "$DAY" ]; then
  chk "a day of archived clips"             200 "$(code "${A[@]}" $API/api/v1/archive/front_door/$DAY)"
  CLIP=$(curl -s "${A[@]}" $API/api/v1/archive/front_door/$DAY | python3 -c "import sys,json;d=json.load(sys.stdin);print(d[0]['clip'] if d else '')" 2>/dev/null)
  # The first version of this route answered 200 with content-length 0: an
  # async Fastify handler that resolves to undefined AFTER reply.send() wipes
  # the body. Assert on BYTES, never on the status code alone.
  chk "an archived clip actually has bytes" yes "$(B=$(curl -s "${A[@]}" "$API$CLIP" | wc -c); [ "$B" -gt 100000 ] && echo yes || echo "only $B")"
  chk "clips support Range (Safari scrubs)" 206 "$(code "${A[@]}" -H 'Range: bytes=0-999' "$API$CLIP")"
  THUMB=$(curl -s "${A[@]}" $API/api/v1/archive/front_door/$DAY | python3 -c "import sys,json;d=json.load(sys.stdin);print(d[0]['thumbnail'] if d else '')" 2>/dev/null)
  chk "thumbnails are small, not 1.4MB frames" yes "$(B=$(curl -s "${A[@]}" "$API$THUMB" | wc -c); [ "$B" -gt 2000 ] && [ "$B" -lt 120000 ] && echo yes || echo "$B bytes")"
fi
chk "a traversal in the archive path is a 404" 404 "$(code "${A[@]}" --path-as-is "$API/api/v1/archive/front_door/2026-11-17/..%2f..%2f..%2fetc%2fpasswd")"

F1=$(curl -s "${A[@]}" $API/api/v1/footage/front_door)
chk "footage days"                         200 "$(code "${A[@]}" $API/api/v1/footage/front_door)"
echo "  $(echo "$F1" | python3 -c "
import sys,json
for d in json.load(sys.stdin): print(f\" {d['day']}: {len(d['hours'])}h\", end='')
print()" 2>/dev/null)"
# Frigate's /recordings returns only the LAST HOUR unless after/before are
# passed — which looked exactly like "the archive has an hour in it".
chk "footage covers more than one hour"    yes "$(echo "$F1" | python3 -c "
import sys,json
d=json.load(sys.stdin)
print('yes' if sum(len(x['hours']) for x in d) > 1 else 'no')" 2>/dev/null)"
HR=$(echo "$F1" | python3 -c "
import sys,json
d=json.load(sys.stdin)
h=(d[0]['hours']+[None])[0] if d else None
print(f\"{h['start']} {h['end']}\" if h else '')" 2>/dev/null)
if [ -n "$HR" ]; then
  set -- $HR
  chk "an hour's HLS playlist"              application/vnd.apple.mpegurl "$(curl -s -o /dev/null -w '%{content_type}' "${A[@]}" "$API/api/v1/footage/front_door/$1/$2/index.m3u8")"
  SEG=$(curl -s "${A[@]}" "$API/api/v1/footage/front_door/$1/$2/index.m3u8" | grep -m1 '\.m4s')
  chk "its segments resolve and stream"     yes "$(B=$(curl -s "${A[@]}" "$API/api/v1/footage/front_door/$1/$2/$SEG" | wc -c); [ "$B" -gt 50000 ] && echo yes || echo "only $B")"
  chk "an absurd range is refused"          413 "$(code "${A[@]}" "$API/api/v1/footage/front_door/$1/$(( $2 + 90000 ))/index.m3u8")"
fi

echo "== lab =="
L=$(curl -s "${A[@]}" $API/api/v1/lab)
chk "lab overview"                         200 "$(code "${A[@]}" $API/api/v1/lab)"
echo "  $(echo "$L" | python3 -c "import sys,json;p=json.load(sys.stdin)['panels'];print(len(p),'panels;',' '.join(x['key']+'='+x.get('state','?') for x in p))" 2>/dev/null)"
# Every panel must BUILD. This used to assert that no panel reported
# state=bad, which conflated two different things: a panel that failed to
# build, and a panel that built correctly and is reporting bad news.
#
# It cost a false failure on 2026-11-28 — the Proxmox host's CPU temperature
# was 185 °F, which the panel is right to call bad. Seven days of history put
# the mean at 174-176 °F with daily peaks to 198 °F, so that check would flap
# forever depending on where the temperature sat when the script ran, and a
# verification that cries wolf about a chronic condition trains you to ignore
# it. The house being unhealthy is not a test failure; the app failing to say
# so is.
#
# labOverview() catches a thrown panel and substitutes icon=error, so that is
# the honest discriminator.
BROKEN=$(echo "$L" | python3 -c "import sys,json;print(sum(1 for x in json.load(sys.stdin)['panels'] if x.get('icon')=='error'))" 2>/dev/null)
chk "every panel built"                    0 "$BROKEN"
# Report what the panels actually say, without asserting on it.
echo "  states: $(echo "$L" | python3 -c "import sys,json;p=json.load(sys.stdin)['panels'];import collections;c=collections.Counter(x.get('state','?') for x in p);print(', '.join(f'{v} {k}' for k,v in sorted(c.items())))" 2>/dev/null)"
for k in host guests storage internet power downloads movies tv books media; do
  chk "lab/$k" 200 "$(code "${A[@]}" $API/api/v1/lab/$k)"
done
chk "unknown lab panel is a 404"           404 "$(code "${A[@]}" $API/api/v1/lab/nope)"
chk "the retired Services panel is gone"   404 "$(code "${A[@]}" $API/api/v1/lab/services)"
# Lab's one verb. The button must be OFFERED (entity exists and the caller may
# call it) — it is never pressed here: it would spawn a real Claude Code
# session on CT105 every run.
chk "Lab offers the start-agent button"    "$AGENT_SCRIPT" "$(echo "$L" | python3 -c "
import sys,json
print(','.join(a['entity_id'] for a in json.load(sys.stdin).get('actions',[])) or 'none')" 2>/dev/null)"
[ "$MEMBER_CHECKS" = yes ] && chk "lab (vida) is hidden"                  404 "$(code "${M[@]}" $API/api/v1/lab)"

echo "== media + metrics =="
chk "media (admin)"                        200 "$(code "${A[@]}" $API/api/v1/media)"
echo "  $(curl -s "${A[@]}" $API/api/v1/media | python3 -c "import sys,json;d=json.load(sys.stdin);print(len(d['latest']),'latest,',len(d['resume']),'resume')" 2>/dev/null)"
[ "$MEMBER_CHECKS" = yes ] && chk "media (vida, allowed)"                200 "$(code "${M[@]}" $API/api/v1/media)"
chk "metrics (admin)"                      200 "$(code "${A[@]}" $API/api/v1/metrics)"
[ "$MEMBER_CHECKS" = yes ] && chk "metrics (vida) is hidden"             404 "$(code "${M[@]}" $API/api/v1/metrics)"

echo "== cookie session =="
# The browser path: no bearer anywhere. /tmp/cookie_login.sh drives the whole
# server-side flow and leaves casa_sid in a jar.
# The session cookie is Secure, so it is never sent over the plain-http
# localhost URL the rest of this script uses. These checks go through the real
# public origin, which is also the path a phone actually takes.
PUB=https://home.devswartz.com
if PID_KEY="$PID_KEY" bash /tmp/cookie_login.sh >/dev/null 2>&1 && [ -s /tmp/casa_jar.txt ]; then
  CJ=(-b /tmp/casa_jar.txt)
  chk "cookie reads /api/v1/me"               200 "$(code "${CJ[@]}" $PUB/api/v1/me)"
  chk "cookie reads rooms"                    200 "$(code "${CJ[@]}" $PUB/api/v1/rooms)"
  # SameSite=Lax blocks a cross-site POST; this is the second lock, and the
  # reason the client sends X-Casa on every mutating request.
  chk "cookie POST without X-Casa is refused" 403 "$(code "${CJ[@]}" -X POST -H 'Content-Type: application/json' -d '{"token":"nope"}' $PUB/api/v1/devices)"
  chk "cookie POST with X-Casa reaches it"    400 "$(code "${CJ[@]}" -X POST -H 'X-Casa: 1' -H 'Content-Type: application/json' -d '{"token":"nope"}' $PUB/api/v1/devices)"
  # A long session is convenience for READS. Since 2026-11-27 that includes
  # Money, at Devon's instruction: signing in is already a passkey, and he did
  # not want a second one for balances. So an aged ceremony must now read both
  # the house AND Money.
  #
  # What a long session must still buy NOTHING for is the physical-security
  # entities. That cannot be proved here by doing it — a verification script
  # must contain no lock/garage/alarm service call, ever, not even one it
  # expects to be refused (the first version of this check did, and only the
  # fact that `lock.front_door` is not a real entity here stopped it from
  # unlocking the front door on every run). It is proved instead by the flag
  # the UI itself keys off, plus the unit tests that run in every build.
  SID=$(awk '/casa_sid/{print $7}' /tmp/casa_jar.txt)
  python3 - "$SID" <<'PY' >/dev/null
import sqlite3, sys
c = sqlite3.connect("/opt/casa/data/casa.db")
c.execute("UPDATE sessions SET auth_time = auth_time - 900 WHERE id = ?", (sys.argv[1],))
c.commit()
PY
  docker compose restart api >/dev/null 2>&1; sleep 6
  chk "an aged session still reads the house"  200 "$(code "${CJ[@]}" $PUB/api/v1/rooms)"
  chk "an aged session reads Money too, now"   200 "$(code "${CJ[@]}" $PUB/api/v1/finance/overview)"
  # Since 2026-11-27 NOTHING in the house asks for a second passkey: the doors
  # came out of step-up on Devon's instruction, so an aged session operates
  # them (after the app's own confirmation sheet, which is not a policy
  # matter). The flag must say so, or the UI will demand a ceremony that the
  # server no longer wants and the tap will dead-end.
  DOORFLAG=$(curl -s "${CJ[@]}" $PUB/api/v1/rooms | python3 -c "
import sys,json
e=[x for r in json.load(sys.stdin)['rooms'] for x in r['entities']]
doors=[x for x in e if x['entity_id'].startswith('lock.') or x['entity_id'].startswith('cover.')]
print('yes' if doors and not any(x['step_up_required'] for x in doors) else 'no')" 2>/dev/null)
  chk "no door asks for a passkey any more"    yes "$DOORFLAG"
else
  echo "  (skipped: could not complete the cookie sign-in)"
fi

# The ceremony still exists for the one thing that kept it. This is a READ of
# the flag the UI keys off — the rack power switch cuts mains to the rack
# never called from a script.
chk "rack power still flagged for a passkey" true "$(curl -s "${A[@]}" $API/api/v1/states/$RACK | python3 -c "import sys,json;print(str(json.load(sys.stdin).get('step_up_required')).lower())" 2>/dev/null)"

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

# --- casa's own collector: the switch, and the credential's one door --------
#
# THESE THREE CHECKS CHANGED MEANING ON 2026-11-29. Read this before trusting
# a pass.
#
# They used to assert "minting is refused BECAUSE the roster says no", which
# was true only while nobody was switched on. The moment Devon's entry said
# `collector: casa`, this block would have MINTED HIM A LIVE CREDENTIAL —
# against the running house, from a verification script, on every run and in
# every session that runs one. Nothing would have failed loudly; the three
# checks would simply have inverted.
#
# So the call now sends `has_credential: true` — the claim a phone that
# already holds one makes — and the checks assert the invariant that holds in
# BOTH worlds and is strictly stronger:
#
#     whatever the roster says, this call mints nothing and leaves the user
#     holding nothing.
#
# Switched off, nothing is minted because the roster refuses. Switched on,
# nothing is minted because the phone says it already has one — which is the
# conditional path added the same day, and which nothing else on the live
# instance exercises. The switch's own value is no longer asserted as a
# literal, because it is a fact about the roster rather than about the code;
# it is printed instead, so a human reads it and a check does not go stale
# the next time somebody is switched on.
DEVW=$(curl -s -X POST "${A[@]}" -H 'Content-Type: application/json' \
  -d "{\"token\":\"$(python3 -c 'print("b2"*32)')\",\"name\":\"verify-collector\",\"want_collector\":true,\"has_credential\":true}" \
  $API/api/v1/devices)
chk "the collector switch is answered, either way"  yes \
  "$(printf '%s' "$DEVW" | python3 -c 'import sys,json;print("yes" if isinstance(json.load(sys.stdin).get("collector_enabled"),bool) else "no")' 2>/dev/null)"
chk "a phone that holds one is minted no second"    none \
  "$(printf '%s' "$DEVW" | python3 -c 'import sys,json;print("MINTED" if "collector" in json.load(sys.stdin) else "none")' 2>/dev/null)"
chk "and this user still holds none"                0 \
  "$(curl -s "${A[@]}" $API/api/v1/devices | python3 -c 'import sys,json;print(len(json.load(sys.stdin)["devices"]))' 2>/dev/null)"
echo "  collector switch for this user: $(printf '%s' "$DEVW" | python3 -c 'import sys,json;print(str(json.load(sys.stdin).get("collector_enabled")).lower())' 2>/dev/null)"
#
# And the credential's blast radius. A `casa1.` bearer is its own tier in
# principalFor(), resolved BEFORE verifyToken and scoped by the preHandler to
# exactly POST /api/v1/ingest/location. An unknown one is refused everywhere,
# and asserting the refusal is the whole test here: no real credential is
# minted for a phone that is not switched on.
FAKECRED=(-H "Authorization: Bearer casa1.00112233445566aa.$(python3 -c 'import secrets;print(secrets.token_urlsafe(32))')")
chk "an unknown collector credential cannot post" 401 \
  "$(code -X POST "${FAKECRED[@]}" -H 'Content-Type: application/json' -d '{}' $API/api/v1/ingest/location)"
chk "an unknown collector credential reads nothing" 401 \
  "$(code "${FAKECRED[@]}" $API/api/v1/people)"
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

echo "== people: the family map =="
# Person keys come from the API's own answer, not from this file: the repo is
# public, and who lives here is config/people.yaml's business. Same reason the
# admin subject is read from config/users.yaml above.
PKEYS=$(curl -s "${A[@]}" $API/api/v1/people | python3 -c "
import sys,json
try: print(' '.join(p['key'] for p in json.load(sys.stdin).get('people',[])))
except Exception: print('')
" 2>/dev/null)
P1=$(echo "$PKEYS" | awk '{print $1}')
[ -n "${P1:-}" ] || echo "  (no people configured — per-person checks skipped)"
chk "people overview (admin)"               200 "$(code "${A[@]}" $API/api/v1/people)"
chk "the map needs a session"               401 "$(code $API/api/v1/people)"
chk "an invisible person is 404, not 403"   404 "$(code "${A[@]}" $API/api/v1/people/nobody)"
[ -n "${P1:-}" ] && chk "timeline for today"                    200 "$(code "${A[@]}" "$API/api/v1/people/$P1/timeline?day=$(date +%F)")"
[ -n "${P1:-}" ] && chk "a malformed day is refused"            404 "$(code "${A[@]}" "$API/api/v1/people/$P1/timeline?day=2026-13-99")"
[ -n "${P1:-}" ] && chk "track defaults to the last 24h"        200 "$(code "${A[@]}" $API/api/v1/people/$P1/track)"
chk "places list"                           200 "$(code "${A[@]}" $API/api/v1/places)"
[ "$MEMBER_CHECKS" = yes ] && chk "the map is symmetric: a member sees it"  200 "$(code "${M[@]}" $API/api/v1/people)"
# Place writes follow the `people` surface, so a member may make one. The body
# is deliberately INVALID — a 1 m radius is below the 25 m floor — so this
# proves the request got PAST authorization and died at validation, without
# ever leaving a stray place behind. A 404 would mean it was refused outright,
# which is no longer the policy.
[ "$MEMBER_CHECKS" = yes ] && chk "a member may create a place"        400 "$(code -X POST "${M[@]}" -H 'Content-Type: application/json' -d '{"name":"verify","lat":12.3456,"lon":-65.4321,"radius_m":1}' $API/api/v1/places)"
# The ingest route exists for casa's own iOS collector. NEVER post a real point
# from a verification run: a fabricated fix would land in a person's actual
# location history and show up in their timeline as a place they never were.
# An empty body proves the route is alive and validating, and writes nothing.
chk "ingest refuses an empty body"          400 "$(code -X POST "${A[@]}" -H 'Content-Type: application/json' -d '{}' $API/api/v1/ingest/location)"
chk "ingest needs a session"                401 "$(code -X POST $API/api/v1/ingest/location)"
# Asking a phone to report. This is the ONE route that calls out to Home
# Assistant, so a verification run must never reach the call: both checks
# below are refused BEFORE any service lookup happens — no session at all, and
# a person key that names nobody. Never point this at a real member: it would
# push to somebody's phone every time the script ran.
chk "locate needs a session"                401 "$(code -X POST $API/api/v1/people/nobody/locate)"
chk "locate for an invisible person is 404" 404 "$(code -X POST "${A[@]}" $API/api/v1/people/nobody/locate)"

echo "  --- map tiles (proxied, so no tile host ever sees the household) ---"
chk "a map tile is served"                  200 "$(code "${A[@]}" $API/api/v1/tiles/2/1/1.png)"
chk "tiles need a session"                  401 "$(code $API/api/v1/tiles/2/1/1.png)"
# Clamping z would answer a z=22 request with the z=19 tile at z=22's
# coordinates: a real picture of the wrong place, with no error anywhere.
chk "zoom 22 is refused, not clamped"       404 "$(code "${A[@]}" $API/api/v1/tiles/22/1/1.png)"
chk "a traversal tile path is refused"      404 "$(code --path-as-is "${A[@]}" "$API/api/v1/tiles/12/../../../etc/passwd")"
echo "  tile came from: $(curl -s -o /dev/null -D - "${A[@]}" $API/api/v1/tiles/2/1/1.png | tr -d '\r' | awk -F': ' '/^[xX]-tile-source/{print $2}')"

echo "  --- the map view itself ---"
# Renamed from people-view.js, 2026-11-29, when the People tab became the Map
# tab. UI only: the surface, the routes, the audit strings and the tables all
# still say `people`, because a renamed SURFACE fails silently — the tab is
# gated on it and a 404 HIDES the tab, and policy.yaml is gitignored config
# that lives on this box. So the stale name is asserted GONE as well as the
# new one present: a deploy that served both would mean the rename only half
# happened.
chk "map view module"                       200 "$(code $API/assets/map-view.js)"
chk "the retired people view is gone"       404 "$(code $API/assets/people-view.js)"
chk "vendored leaflet js"                   200 "$(code $API/assets/vendor/leaflet.js)"
chk "vendored leaflet css"                  200 "$(code $API/assets/vendor/leaflet.css)"
# A family map must not phone anyone. The ONLY external origin allowed to
# appear is openstreetmap.org, which is the attribution link OSM's licence
# requires; anything else means a CDN, a font, a tile host or a geocoder got
# in, and with it a third party learning where this family is.
chk "the map view calls nothing external"    0 "$(curl -s $API/assets/map-view.js | grep -oE 'https?://[a-z0-9.-]+' | grep -cv 'openstreetmap\.org' || true)"
chk "no external url() in the stylesheet"    0 "$(curl -s $API/assets/styles.css | grep -cE 'url\(\s*.?https?:' || true)"
echo "  $(curl -s "${A[@]}" $API/api/v1/people | python3 -c "
import sys,json
d=json.load(sys.stdin)
for p in d.get('people',[]):
    where=p.get('place_name') or (f\"{round((p.get('distance_m') or 0)/1609.34,1)} mi {p.get('bearing') or ''} of home\" if p.get('distance_m') is not None else 'unknown')
    print(f\"{p['name']}: {where}\" + (' [stale]' if p.get('stale') else ''), end='  |  ')
" 2>/dev/null)"
echo "  $(curl -s "${A[@]}" $API/api/v1/health | python3 -c "
import sys,json
d=json.load(sys.stdin).get('people',{})
print('store:', d.get('points'), 'points,', d.get('visits'), 'visits, backfilled', d.get('backfilled'), ', push_ha', d.get('push_ha'))
" 2>/dev/null)"

# A green run with checks MISSING is worse than a red one: nothing in the
# output says anything is wrong, so you have to already know the number.
#
# Earned on 2026-11-28. I copied this file from a branch that did not carry
# the People section over the deployed copy that did, losing 18 checks. The
# run then reported "76 passed, 0 failed" and read as a pass. Absence read as
# success — the same shape as a seeder that finds nothing, marks itself done
# and reports fine.
#
# Deliberately asymmetric: FEWER checks than expected is a failure, more is
# not. Adding checks never breaks this; losing them always does. Raise the
# floor when a section is merged in — and if someone forgets, the run still
# passes rather than blocking on a stale constant.
CHECKS_EXPECTED=108
TOTAL=$((PASS + FAIL))

echo
echo "  $PASS passed, $FAIL failed  ($TOTAL checks, expected at least $CHECKS_EXPECTED)"
if [ "$TOTAL" -lt "$CHECKS_EXPECTED" ]; then
  echo "  TRUNCATED: $((CHECKS_EXPECTED - TOTAL)) checks did not run. This is a FAILURE," >&2
  echo "  whatever the pass count says — a section is missing from this copy." >&2
  exit 1
fi
[ "$FAIL" -eq 0 ] || exit 1
