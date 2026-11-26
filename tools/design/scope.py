"""Shared data layer for the ground-up Home designs.

Reads the live /api/v1/rooms payload and the pinned scope, and hands each
design direction the same structure so they differ only in how they look.
"""
import json, re, io, os

ICON_DIR = '/home/agent/casa/web/assets/icons'

def icon(name, cls=''):
    p = os.path.join(ICON_DIR, (name or 'bolt') + '.svg')
    if not os.path.exists(p):
        p = os.path.join(ICON_DIR, 'bolt.svg')
    s = io.open(p).read()
    paths = ''.join(re.findall(r'<path[^>]*/>|<path[^>]*>.*?</path>', s, re.S))
    paths = re.sub(r'\sfill="[^"]*"', '', paths)
    m = re.search(r'viewBox="([^"]+)"', s)
    if not m or not paths:
        return ''
    c = f' class="{cls}"' if cls else ''
    return f'<svg{c} viewBox="{m.group(1)}" fill="currentColor" aria-hidden="true">{paths}</svg>'

ROOM_ORDER = ['Living Room', 'Basement', 'Master Bedroom', 'Dining Room', 'Bonus Room', 'Office']
ON_STATES = {'on', 'open', 'playing', 'cleaning', 'heat', 'cool', 'heat_cool'}

# The evening scene: which lights are on and at what level. Real entities,
# plausible levels, so the design is judged against a lived-in house.
EVENING = {'Living Room Floor Lamp': 35, 'Living Room Window Lamp': 12,
           'Office Light': 85, 'Reading light': 60, 'Living Room Light': None,
           'TV Area lights': 45}

def short(name, area):
    n = re.sub(r'^Channel \d+ ', '', name)
    if n.lower().startswith(area.lower()):
        n = n[len(area):].strip() or n
    return n

def load(path='/tmp/rooms.json'):
    rooms = json.load(open(path))['rooms']
    by = {r['area']: list(r['entities']) for r in rooms}
    scripts = by.pop('Shortcuts', [])
    # The top row owns the locks, the garage and all-lights-off.
    locks  = [e for a in list(by) for e in by[a] if e['domain'] == 'lock']
    garage = next((e for a in list(by) for e in by[a] if e['domain'] == 'cover'), None)
    climate = next((e for a in list(by) for e in by[a] if e['domain'] == 'climate'), None)
    for a in list(by):
        by[a] = [e for e in by[a] if e['domain'] not in ('lock', 'cover', 'climate')]
    cozy = next((s for s in scripts if s['name'] == 'Living Room Cozy Mode'), None)
    if cozy:
        by.setdefault('Living Room', []).append(cozy)
    by = {a: v for a, v in by.items() if v}
    return {
        'rooms': [(a, by[a]) for a in ROOM_ORDER if a in by],
        'locks': locks, 'garage': garage, 'climate': climate,
        'all_off': next((s for s in scripts if s['name'] == 'All Lights Off'), None),
        'lock_up': next((s for s in scripts if s['name'] == 'Lock Up'), None),
        'levels':  [s for s in scripts if s['name'] in ('Upstairs Lights Off', 'Basement Off')],
    }

def state_of(e, evening):
    """Returns (on, level_or_None, label)."""
    dead = e['state'] == 'unavailable'
    if dead:
        return False, None, 'Unavailable'
    if evening and e['name'] in EVENING:
        lvl = EVENING[e['name']]
        return True, (lvl if e.get('dimmable') else None), (f'{lvl}%' if lvl and e.get('dimmable') else 'On')
    on = e['state'] in ON_STATES
    if e['domain'] == 'vacuum':
        return False, None, 'Docked'
    if e['domain'] in ('script', 'scene'):
        return False, None, 'Run'
    return on, None, ('On' if on else 'Off')
