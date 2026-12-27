#!/bin/bash
# The thermostat's own built-in program (see docs/ops/thermostat-away.md).
# casa and Home Assistant have no control for it, so this talks to the AirEase
# cloud from inside the Home Assistant container, with the login HA already has.
# Run on CT105:
#   scripts/thermostat-program.sh status       read only
#   scripts/thermostat-program.sh winter       winter program on, Away off
#   scripts/thermostat-program.sh hold 62      program off, Away off, hold heat at 62
set -euo pipefail
cmd=${1:-status}; heat=${2:-0}
case "$cmd" in status|winter) ;; hold) [[ "$heat" =~ ^[0-9]+$ ]] && (( heat >= 55 && heat <= 75 )) || { echo "hold needs a temperature from 55 to 75" >&2; exit 2; } ;;
  *) echo "usage: $0 status | winter | hold <55-75>" >&2; exit 2 ;; esac
py=$(base64 -w0 <<'PY'
import datetime, re, sys, time, requests
cmd, heat = sys.argv[1], int(sys.argv[2])
s = open('/config/secrets.yaml').read()
g = lambda k: re.search(r'^' + k + r':\s*(.+?)\s*$', s, re.M).group(1).strip('\'"')
auth = (g('comfortsync_username'), g('comfortsync_password'))
U = 'https://services.mycomfortsync.com/DBAcessService.svc/'
def ok(r, what):
    if r.status_code != 200: sys.exit(f'{what}: the cloud answered {r.status_code}; stopped here')
    return r
sn = ok(requests.get(U + 'GetSystemsInfo', params={'UserId': auth[0]}, auth=auth, timeout=15), 'login').json()['Systems'][0]['Gateway_SN']
def read(label):
    z = ok(requests.get(U + 'GetTStatInfoList', params={'gatewaysn': sn, 'TempUnit': 0}, auth=auth, timeout=15), 'read').json()['tStatInfo'][0]
    print(datetime.datetime.now().strftime('%a %H:%M:%S'), label + ':',
          'program', 'on' if str(z['Program_Schedule_Mode']) == '1' else 'off', f"(schedule {z['Program_Schedule_Selection']}),",
          'Away', 'on' if z['Away_Mode'] else 'off' , f"| heat {z['Heat_Set_Point']} cool {z['Cool_Set_Point']} fan {z['Fan_Mode']}",
          f"| room {z['Indoor_Temp']} status {z['System_Status']} mode {z['Operation_Mode']} link {z['ConnectionStatus']}", flush=True)
    return z
def put(path, **kw): ok(requests.put(U + path, auth=auth, timeout=20, **kw), path)
z = read('now')
if cmd == 'status': sys.exit()
if z['ConnectionStatus'] != 'GOOD': sys.exit('the thermostat is not connected; nothing sent')
h = heat if cmd == 'hold' else z['Heat_Set_Point']
if z['Away_Mode']:
    put('SetAwayModeNew', params=dict(gatewaysn=sn, zonenumber=0, awaymode=0, heatsetpoint=h, coolsetpoint=z['Cool_Set_Point'], fanmode=0, tempscale=0))
    time.sleep(10)
base = dict(Cool_Set_Point=z['Cool_Set_Point'], Heat_Set_Point=h, Fan_Mode=0, Operation_Mode=z['Operation_Mode'],
            Pref_Temp_Units=0, Zone_Number=0, GatewaySN=sn)
put('SetProgramInfoNew', json=dict(base, Program_Schedule_Mode=1 if cmd == 'winter' else 0, Program_Schedule_Selection=1))
time.sleep(15)
if cmd == 'hold':   # turning the program off brings back an old set point, so send ours after it
    put('SetTStatInfo', json=base); time.sleep(15)
z = read('after')
if str(z['Program_Schedule_Mode']) != ('1' if cmd == 'winter' else '0') or z['Away_Mode'] or (cmd == 'hold' and z['Heat_Set_Point'] != heat):
    sys.exit('it did NOT take')
PY
)
ssh -o ConnectTimeout=15 root@192.168.12.50 "qm guest exec 101 --timeout 150 -- sh -c 'echo $py | base64 -d | docker exec -i homeassistant python3 - $cmd $heat'" |
  python3 -c "import json,sys; d=json.load(sys.stdin); print(d.get('out-data',''),end=''); print(d.get('err-data',''),end='',file=sys.stderr); sys.exit(d.get('exitcode',1))"
