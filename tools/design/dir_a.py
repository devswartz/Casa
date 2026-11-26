"""Direction A — "Paper". Light-first, warm, editorial. Generous tiles, colour
only where something is actually on, a level bar rather than a full flood."""
import sys, io; sys.path.insert(0, '/home/agent/casa/tools/design')
from scope import load, icon, short, state_of

HUE = {'light':'38 92%','switch':'38 92%','fan':'190 70%','vacuum':'255 55%',
       'media_player':'280 60%','script':'150 45%','scene':'150 45%'}

def tile(e, area, evening, wide=False):
    on, lvl, label = state_of(e, evening)
    dead = e['state'] == 'unavailable'
    act  = e['domain'] in ('script','scene')
    hue  = HUE.get(e['icon'] if e['icon'] in HUE else e['domain'], '38 92%')
    if e['icon'] == 'local_fire_department': hue = '16 90%'
    if e['icon'] == 'mode_heat':             hue = '12 85%'
    if e['icon'] == 'mode_fan':              hue = '190 70%'
    cls = ' is-on' if on else ''
    cls += ' dead' if dead else ''
    cls += ' wide' if wide else ''
    cls += ' act' if act else ''
    bar = (f'<span class="lvl"><i style="width:{lvl}%"></i></span>' if (on and lvl) else '')
    return f'''<button class="tile{cls}" style="--h:{hue}" type="button">
      <span class="chip">{icon(e['icon'])}</span>
      <span class="body"><b>{short(e['name'], area)}</b><s>{label}</s></span>
      {bar}
    </button>'''

def build(evening=False):
    d = load()
    lit = sum(1 for _, ents in d['rooms'] for e in ents if state_of(e, evening)[0])
    unlocked = evening
    o = []
    o.append(f'''<header class="hdr">
      <h1>Home</h1>
      <p class="sub">{'<b>'+str(lit)+' on</b>' if lit else 'Nothing on'} ·
        {'<em>back door unlocked</em>' if unlocked else 'locked'} ·
        {'garage open' if evening else 'garage closed'} · 69&deg;</p>
    </header>''')

    o.append(f'''<div class="strip">
      <button class="pill {'warn' if unlocked else 'good'}" type="button">{icon('lock')}
        <span>{'Unlocked' if unlocked else 'Locked'}</span></button>
      <button class="pill {'warn' if evening else ''}" type="button">{icon('garage')}
        <span>{'Open' if evening else 'Closed'}</span></button>
      <button class="pill" type="button">{icon('lightbulb')}<span>All off</span></button>
    </div>''')

    o.append(f'''<section class="climate">
      <span class="t">69<i>&deg;F</i></span>
      <span class="c">Heating · holds to 85</span>
      <span class="step"><b>−</b><b>+</b></span>
    </section>''')

    for area, ents in d['rooms']:
        on_here = sum(1 for e in ents if state_of(e, evening)[0])
        o.append(f'<section class="room"><h2>{area}<span>{str(on_here)+" on" if on_here else ""}</span></h2>'
                 '<div class="grid">' +
                 ''.join(tile(e, area, evening, wide=(len(ents) % 2 == 1 and i == len(ents)-1))
                         for i, e in enumerate(ents)) + '</div></section>')

    o.append('<section class="levels"><h2>Lights off</h2><div class="lrow">' +
             ''.join(f'<button class="pill wide" type="button">{icon("power_settings_new")}'
                     f'<span>{s["name"].replace(" Lights Off","").replace(" Off","")}</span></button>'
                     for s in sorted(d['levels'], key=lambda x: x['name'], reverse=True)) +
             '</div></section>')

    o.append('<nav class="tabs">' + ''.join(
      f'<button class="{"sel" if k=="Home" else ""}" type="button">{icon(v)}<span>{k}</span></button>'
      for k, v in [('Home','home'),('Cameras','videocam'),('Lab','monitoring'),
                   ('Money','account_balance_wallet'),('Ask','chat_bubble')]) + '</nav>')
    return '\n'.join(o)

if __name__ == '__main__':
    css = io.open('/home/agent/casa/tools/design/dir_a.css').read()
    for name, eve in [('a_day', False), ('a_eve', True)]:
        io.open(f'/tmp/{name}.html','w').write(
          '<!doctype html><html lang="en"><head><meta charset="utf-8">'
          '<meta name="viewport" content="width=device-width,initial-scale=1">'
          f'<title>Casa Home</title><style>{css}</style></head>'
          f'<body class="{"eve" if eve else "day"}">{build(eve)}</body></html>')
        print(f'  {name}.html')
