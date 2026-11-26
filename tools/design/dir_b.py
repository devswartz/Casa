"""Direction B — "Lumen". The house as a list, not a grid. Every control is a
full-width row whose background fills to its own brightness, so the level is
the row. Handles long names, lopsided rooms, and 21 controls in far less
scroll than a 2-up grid."""
import sys, io; sys.path.insert(0, '/home/agent/casa/tools/design')
from scope import load, icon, short, state_of

HUE = {'light':'40 94%','switch':'40 94%','local_fire_department':'16 92%',
       'mode_heat':'10 88%','mode_fan':'190 72%','cleaning_services':'258 60%',
       'tv':'282 62%','script':'152 48%','scene':'152 48%'}

def row(e, area, evening):
    on, lvl, label = state_of(e, evening)
    dead = e['state'] == 'unavailable'
    act  = e['domain'] in ('script','scene')
    hue  = HUE.get(e['icon'], HUE.get(e['domain'], '40 94%'))
    cls  = (' on' if on else '') + (' dead' if dead else '') + (' act' if act else '')
    fill = f'--lvl:{lvl}%' if (on and lvl) else ('--lvl:100%' if on else '--lvl:0%')
    return f'''<button class="row{cls}" style="--h:{hue};{fill}" type="button">
      <span class="fill"></span>
      <span class="ic">{icon(e['icon'])}</span>
      <span class="nm">{short(e['name'], area)}</span>
      <span class="st">{label}</span>
    </button>'''

def build(evening=False):
    d = load()
    lit = sum(1 for _, ents in d['rooms'] for e in ents if state_of(e, evening)[0])
    o = []
    o.append(f'''<header class="hd">
      <div class="hrow"><h1>Home</h1><span class="deg">69&deg;</span></div>
      <p class="sub">{'<b>'+str(lit)+' lights on</b>' if lit else 'Nothing on'} ·
        {'<em>back door unlocked</em>' if evening else 'all locked'} ·
        {'<em>garage open</em>' if evening else 'garage closed'}</p>
    </header>''')

    o.append(f'''<div class="house">
      <button class="hb {'warn' if evening else 'ok'}" type="button">{icon('lock')}
        <b>{'Unlocked' if evening else 'Locked'}</b><s>Lock up</s></button>
      <button class="hb {'warn' if evening else ''}" type="button">{icon('garage')}
        <b>{'Open' if evening else 'Closed'}</b><s>Garage</s></button>
      <button class="hb" type="button">{icon('lightbulb')}<b>All off</b><s>Lights</s></button>
    </div>''')

    for area, ents in d['rooms']:
        on_here = sum(1 for e in ents if state_of(e, evening)[0])
        tag = f'<span>{on_here} on</span>' if on_here else ''
        o.append(f'<section class="rm"><h2>{area}{tag}</h2><div class="rows">' +
                 ''.join(row(e, area, evening) for e in ents) + '</div></section>')

    o.append('<section class="rm"><h2>Lights off</h2><div class="rows">' +
             ''.join(f'<button class="row act" style="--h:152 48%;--lvl:0%" type="button">'
                     f'<span class="fill"></span><span class="ic">{icon("power_settings_new")}</span>'
                     f'<span class="nm">{s["name"].replace(" Lights Off","").replace(" Off","")}</span>'
                     f'<span class="st">Run</span></button>'
                     for s in sorted(d['levels'], key=lambda x: x['name'], reverse=True)) +
             '</div></section>')

    o.append('<nav class="tabs">' + ''.join(
      f'<button class="{"sel" if k=="Home" else ""}" type="button">{icon(v)}<span>{k}</span></button>'
      for k, v in [('Home','home'),('Cameras','videocam'),('Lab','monitoring'),
                   ('Money','account_balance_wallet'),('Ask','chat_bubble')]) + '</nav>')
    return '\n'.join(o)

if __name__ == '__main__':
    css = io.open('/home/agent/casa/tools/design/dir_b.css').read()
    for name, eve in [('b_day', False), ('b_eve', True)]:
        io.open(f'/tmp/{name}.html','w').write(
          '<!doctype html><html lang="en"><head><meta charset="utf-8">'
          '<meta name="viewport" content="width=device-width,initial-scale=1">'
          f'<title>Casa Home</title><style>{css}</style></head>'
          f'<body class="{"eve" if eve else "day"}">{build(eve)}</body></html>')
        print(f'  {name}.html')
