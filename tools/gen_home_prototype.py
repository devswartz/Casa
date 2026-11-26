import json, re, io, os, sys

ICON_DIR = '/home/agent/casa/web/assets/icons'
def icon(name):
    """Inline a Material Symbol path so it can take currentColor."""
    p = os.path.join(ICON_DIR, name + '.svg')
    if not os.path.exists(p): return ''
    s = io.open(p).read()
    paths = ''.join(re.findall(r'<path[^>]*/>|<path[^>]*>.*?</path>', s, re.S))
    paths = re.sub(r'\sfill="[^"]*"', '', paths)
    m = re.search(r'viewBox="([^"]+)"', s)
    if not m or not paths: return ''
    vb = m.group(1)
    return f'<svg viewBox="{vb}" fill="currentColor" aria-hidden="true">{paths}</svg>'

# glyph · hue · whether a lit tile needs dark ink. A bright amber tile with
# white text is unreadable; the same white on indigo is fine. Decided per hue
# rather than globally, which is the whole reason the first pass looked washed.
DOMAIN = {
  'light':        ('lightbulb',           '42 95%',  True),
  'switch':       ('power_settings_new',  '202 85%', False),
  'fan':          ('mode_fan',            '188 80%', True),
  'climate':      ('thermostat',          '18 88%',  False),
  'lock':         ('lock',                '150 55%', False),
  'cover':        ('garage',              '222 40%', False),
  'media_player': ('tv',                  '280 70%', False),
  'vacuum':       ('cleaning_services',   '255 60%', False),
  'script':       ('bolt',                '48 90%',  True),
}
SECURITY_DOMAINS = {'lock', 'cover'}
SCRIPT_ICON = {
  'Lock Up': 'lock', 'Living Room Cozy Mode': 'thermostat', 'Movie Mode': 'movie',
  'All Lights Off': 'power_settings_new', 'Upstairs Lights Off': 'power_settings_new',
  'Basement Off': 'power_settings_new', 'Basement Lights': 'lightbulb',
}
# What gets a seat in the row, in order. Everything else (the seven
# vacuum-a-room scripts) lives behind "more" — they are real, just not what
# you open the app for.
SHORTCUT_ORDER = ['Living Room Cozy Mode', 'Movie Mode', 'Basement Lights']
LIGHTS_OFF = ['Upstairs Lights Off', 'Basement Off']
SHORT_LABEL = {'Living Room Cozy Mode': 'Cozy', 'Basement Lights': 'Basement on',
               'Upstairs Lights Off': 'Upstairs', 'Basement Off': 'Basement',
               'Movie Mode': 'Movie', 'Lock Up': 'Lock up',
               'All Lights Off': 'Everything', 'Upstairs Lights Off': 'Upstairs',
               'Basement Off': 'Basement'}

rooms = json.load(open('/tmp/rooms.json'))['rooms']
by = {r['area']: list(r['entities']) for r in rooms}
scripts = by.pop('Shortcuts', [])

# Hoist every lock and cover into Outside, wherever HA files them, and keep
# the genuinely-outside entities with them. Climate is the hero, not a tile.
outside = by.pop('Outside', [])
for area in list(by):
    keep, moved = [], []
    for e in by[area]:
        (moved if e['domain'] in SECURITY_DOMAINS else keep).append(e)
    by[area] = keep
    outside = moved + outside
outside = [e for e in outside if e['domain'] in SECURITY_DOMAINS] + \
          [e for e in outside if e['domain'] not in SECURITY_DOMAINS]
# scene.lock_up sets exactly the two locks and nothing else (verified in
# scenes.yaml), so it IS the lock card's button — never also a tile.
scripts = [s for s in scripts if s['name'] != 'Lock Up']
by['Outside'] = outside
BY = by
for area in list(by):
    by[area] = [e for e in by[area] if e['domain'] != 'climate']
    if not by[area]: by.pop(area)
# Outside leads: the things you check before leaving or going to bed. Both
# locks and the garage are lifted out of whatever room HA files them under,
# because "is the house shut" is one question, not three rooms.
ORDER = ['Living Room','Basement','Master Bedroom','Office','Dining Room',
         'Kitchen','Bonus Room','Outside']

def short(name, area):
    n = re.sub(r'^Channel \d+ ', '', name)
    if area != 'Unassigned' and n.lower().startswith(area.lower()):
        n = n[len(area):].strip() or n
    return n

ON = {'on','open','playing','cleaning','heat','cool','heat_cool'}

def action(e):
    """A scene or script inside a room section. It has no state worth showing —
    "Lock Up · Off" is nonsense — so it renders as a thing you press."""
    g = SCRIPT_ICON.get(e['name'], 'bolt')
    return (f'<button class="t act wide" type="button">'
            f'<span class="g">{icon(g)}</span>'
            f'<span class="n">{SHORT_LABEL.get(e["name"], e["name"])}</span>'
            f'<span class="run">Run</span></button>')

def tile(e, area, demo_on=False, wide=False):
    dom = e['domain']
    g, hue, darkink = DOMAIN.get(dom, ('bolt', '220 10%', False))
    dead = e['state'] == 'unavailable'
    on = (e['state'] in ON or demo_on) and not dead
    secure = e.get('step_up_required')
    sub = {'lock':'Locked' if e['state']=='locked' else 'Unlocked',
           'cover':'Closed' if e['state']=='closed' else 'Open',
           'climate':'69° · heating'}.get(dom, 'Unavailable' if dead else ('On' if on else 'Off'))
    cls = ' on' if on else ''
    cls += ' dead' if dead else ''
    cls += ' secure' if secure else ''
    cls += ' wide' if wide else ''
    if darkink: cls += ' darkink'
    return f'''<button class="t{cls}" style="--h:{hue}" type="button">
      <span class="g">{icon(g)}</span>
      <span class="n">{short(e['name'], area)}</span>
      <span class="s">{sub}</span>
    </button>'''

def build(evening=False):
    # `by` is module-level and this function used to strip locks out of it,
    # so the second render saw a house with zero doors. Never mutate it.
    import copy
    by = copy.deepcopy(BY)
    lit = {'Living Room Light','Living Room Floor Lamp','Fireplace Plug','Office Light'} if evening else set()
    out = []
    on_count = len(lit)
    # The status line must agree with the card beneath it.
    status = ('<b>4 on</b> · <em>back door unlocked</em> · garage open' if evening
              else 'Nothing on · both doors locked · garage closed')
    out.append(f'''<header class="top">
      <div class="trow"><h1>Home</h1><button class="rnd" type="button">{icon("search")}</button></div>
      <p class="st">{status} · <b>69°</b> holding heat</p>
    </header>''')

    out.append('<main>')

    # ---- the top card -------------------------------------------------
    # One question — is the house shut — then the two controls reached for
    # most. Individual door tiles are gone: nobody locks one door.
    locks  = [e for e in by.get('Outside', []) if e['domain'] == 'lock']
    garage = next((e for e in by.get('Outside', []) if e['domain'] == 'cover'), None)
    # In the evening frame, show the state that actually matters: a door left
    # unlocked. The quiet frame shows the house as it really is right now.
    unlocked = ([e for e in locks if 'back' in e['name'].lower()] if evening
                else [e for e in locks if e['state'] != 'locked'])
    if unlocked:
        lock_state = ('alert', 'Back door unlocked',
                      'for 12 minutes · everything else locked')
        lock_cta = 'Lock up'
    else:
        lock_state = ('ok', 'House locked', f'{len(locks)} doors')
        lock_cta = 'Unlock'
    g_open = bool(evening) or (garage and garage['state'] != 'closed')
    out.append(f'''<section class="topcard">
      <button class="lockrow {lock_state[0]}" type="button">
        <span class="g">{icon('lock')}</span>
        <span class="lt"><b>{lock_state[1]}</b><s>{lock_state[2]}</s></span>
        <span class="cta">{lock_cta}</span>
      </button>
      <div class="pair">
        <button class="cell{' open' if g_open else ''}" type="button">
          <span class="g">{icon('garage')}</span>
          <span class="n">Garage</span>
          <span class="s">{'Open' if g_open else 'Closed'}</span>
        </button>
        <button class="cell" type="button">
          <span class="g">{icon('power_settings_new')}</span>
          <span class="n">All lights</span>
          <span class="s">Turn off</span>
        </button>
      </div>
    </section>''')

    def section(area):
        ents = by.get(area, [])
        devices = [e for e in ents if e['domain'] not in ('script', 'scene')]
        ents = devices + [e for e in ents if e['domain'] in ('script', 'scene')]
        if not ents: return ''
        lit_here = sum(1 for e in devices if e['name'] in lit)
        meta = (f'{lit_here} on' if lit_here
                else f'{len(devices)} device' + ('s' if len(devices) != 1 else ''))
        return (f'<section class="room"><div class="rh"><h2>{area}</h2><span>{meta}</span></div><div class="grid">'
                + ''.join(action(e) if e['domain'] in ('script','scene')
                          else tile(e, area, e['name'] in lit,
                                    wide=(len(devices) % 2 == 1 and i == len(devices) - 1))
                          for i, e in enumerate(ents)) + '</div></section>')
    by['Outside'] = [e for e in by.get('Outside', [])
                     if e['domain'] not in ('lock', 'cover')]

    # climate hero
    out.append(f'''<section class="hero">
      <span class="g big">{icon("thermostat")}</span>
      <div class="ht"><span class="deg">69<i>°F</i></span><span class="hs">ComfortSync · heating</span></div>
      <div class="step"><span>−</span><b>69</b><span>+</span></div>
    </section>''')
    # Lights are a turn-OFF, by level. One row, three targets, no ambiguity.
    offs = [s for s in scripts if s['name'] in LIGHTS_OFF]
    offs.sort(key=lambda s: LIGHTS_OFF.index(s['name']))
    out.append('<section class="offrow"><div class="rh"><h2>Lights off by level</h2></div><div class="offs two">' +
      ''.join(f'<button class="off" type="button">{icon("power_settings_new")}'
              f'<span>{SHORT_LABEL.get(s["name"], s["name"])}</span></button>' for s in offs) +
      '</div></section>')

    # Modes and the one light action that is a turn-ON.
    modes = [s for s in scripts if s['name'] in SHORTCUT_ORDER]
    modes.sort(key=lambda s: SHORTCUT_ORDER.index(s['name']))
    rest = len([s for s in scripts if s['name'] not in SHORTCUT_ORDER + LIGHTS_OFF])
    out.append('<div class="scenes">' + ''.join(
      f'<button class="sc" type="button">{icon(SCRIPT_ICON.get(s["name"],"bolt"))}'
      f'<span>{SHORT_LABEL.get(s["name"], s["name"])}</span></button>' for s in modes) +
      (f'<button class="sc more" type="button"><span>{rest} more</span></button>' if rest else '') + '</div>')

    for area in ORDER:
        ents = by.get(area, [])
        devices = [e for e in ents if e['domain'] not in ('script', 'scene')]
        ents = devices + [e for e in ents if e['domain'] in ('script', 'scene')]
        if not ents: continue
        lit_here = sum(1 for e in devices if e['name'] in lit)
        meta = (f'{lit_here} on' if lit_here
                else f'{len(devices)} device' + ('s' if len(devices) != 1 else ''))
        out.append(f'<section class="room"><div class="rh"><h2>{area}</h2><span>{meta}</span></div>'
                   '<div class="grid">' +
                   ''.join(
                       action(e) if e['domain'] in ('script', 'scene')
                       else tile(e, area, e['name'] in lit,
                                 wide=(len(devices) % 2 == 1 and i == len(devices) - 1))
                       for i, e in enumerate(ents)) + '</div></section>')
    out.append('</main>')
    out.append('<nav class="tabs">' + ''.join(
      f'<button class="{"sel" if k=="Home" else ""}" type="button">{icon(v)}<span>{k}</span></button>'
      for k, v in [('Home','home'),('Cameras','videocam'),('Lab','monitoring'),('Money','account_balance_wallet'),('Ask','chat_bubble')]
    ) + '</nav>')
    return '\n'.join(out)

css = io.open('/tmp/home_v2.css').read()
day, eve = build(False), build(True)
SKY = '<div class="sky"></div><div class="grain"></div>'
toggle = '''
<div class="revbar">
  <button type="button" id="b-day" aria-pressed="true">Daytime · nothing on</button>
  <button type="button" id="b-eve" aria-pressed="false">Evening · four on</button>
</div>
<script>
const B=document.body, day=document.getElementById('b-day'), eve=document.getElementById('b-eve');
function go(e){
  B.className = e ? 'evening' : 'day';
  document.getElementById('scene-day').hidden = e;
  document.getElementById('scene-eve').hidden = !e;
  day.setAttribute('aria-pressed', String(!e)); eve.setAttribute('aria-pressed', String(e));
}
day.onclick=()=>go(false); eve.onclick=()=>go(true);
</script>'''
revcss = '''
.revbar{position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:30;display:flex;gap:6px;
  padding:5px;border-radius:999px;background:rgba(128,128,128,.22);backdrop-filter:blur(18px)}
.revbar button{border:0;border-radius:999px;padding:8px 14px;font:600 12px/1 ui-rounded,system-ui,sans-serif;
  background:transparent;color:var(--ink-2)}
.revbar button[aria-pressed="true"]{background:var(--glass);color:var(--ink);
  box-shadow:inset 0 0 0 .5px var(--edge)}
.top{padding-top:62px}
'''
html = ('<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
        f'<title>Casa Home</title><style>{css}{revcss}</style></head>'
        f'<body class="day">{SKY}<div id="scene-day">{day}</div><div id="scene-eve" hidden>{eve}</div>{toggle}</body></html>')
io.open('/tmp/home_v2_both.html','w').write(html)
print(f'  combined: {len(html)//1024} KB')
