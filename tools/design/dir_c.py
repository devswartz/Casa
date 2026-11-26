"""Direction C — bright, friendly, a real photograph behind frosted glass.
Everything the UI draws is translucent and sits on the picture; the picture
is soft enough (a pastel sky over a calm sea) that text stays legible."""
import sys, io, base64, json; sys.path.insert(0, '/home/agent/casa/tools/design')
from scope import load, icon, short, state_of

HUE = {'light':'38 95%','switch':'38 95%','local_fire_department':'14 92%',
       'mode_heat':'8 88%','mode_fan':'192 75%','cleaning_services':'258 62%',
       'tv':'284 64%','script':'150 50%','scene':'150 50%'}

def hue_of(e):
    return HUE.get(e['icon'], HUE.get(e['domain'], '38 95%'))

def tile(e, area, evening, wide=False):
    on, lvl, label = state_of(e, evening)
    dead = e['state'] == 'unavailable'
    act  = e['domain'] in ('script','scene')
    cls  = (' on' if on else '') + (' dead' if dead else '') + (' wide' if wide else '') + (' act' if act else '')
    bar  = f'<span class="lvl"><i style="width:{lvl}%"></i></span>' if (on and lvl) else ''
    return f'''<button class="tile{cls}" style="--h:{hue_of(e)}" type="button">
      <span class="chip">{icon(e['icon'])}</span>
      <span class="txt"><b>{short(e['name'], area)}</b><s>{label}</s></span>
      {bar}
    </button>'''

def build(evening=False):
    d = load()
    lit = sum(1 for _, ents in d['rooms'] for e in ents if state_of(e, evening)[0])
    o = []
    o.append(f'''<header class="hd">
      <h1>Home</h1>
      <p class="sub">{'<b>'+str(lit)+' on</b>' if lit else 'Nothing on'} ·
        {'<em>back door unlocked</em>' if evening else 'everything locked'} ·
        {'<em>garage open</em>' if evening else 'garage closed'} · 69&deg;</p>
    </header>''')

    o.append(f'''<div class="house glass">
      <button class="hc {'warn' if evening else 'ok'}" type="button">
        <span class="chip">{icon('lock')}</span>
        <b>{'Unlocked' if evening else 'Locked'}</b><s>{'Lock up' if evening else 'Front &amp; back'}</s></button>
      <button class="hc {'warn' if evening else ''}" type="button">
        <span class="chip">{icon('garage')}</span>
        <b>{'Open' if evening else 'Closed'}</b><s>Garage</s></button>
      <button class="hc lights" type="button">
        <span class="chip">{icon('lightbulb')}</span>
        <b>All off</b><s>Lights</s></button>
    </div>''')

    o.append(f'''<section class="climate glass">
      <span class="chip warm">{icon('thermostat')}</span>
      <span class="ct"><b>69<i>&deg;F</i></b><s>ComfortSync · heating</s></span>
      <span class="stp"><em>−</em><em>+</em></span>
    </section>''')

    for area, ents in d['rooms']:
        on_here = sum(1 for e in ents if state_of(e, evening)[0])
        o.append(f'<section class="room"><h2>{area}'
                 f'<span>{str(on_here)+" on" if on_here else ""}</span></h2>'
                 '<div class="grid">' +
                 ''.join(tile(e, area, evening, wide=(len(ents) % 2 == 1 and i == len(ents)-1))
                         for i, e in enumerate(ents)) + '</div></section>')

    o.append('<section class="room"><h2>Lights off</h2><div class="grid two">' +
             ''.join(f'<button class="tile act wide2" style="--h:150 50%" type="button">'
                     f'<span class="chip">{icon("power_settings_new")}</span>'
                     f'<span class="txt"><b>{s["name"].replace(" Lights Off","").replace(" Off","")}</b>'
                     f'<s>Run</s></span></button>'
                     for s in sorted(d['levels'], key=lambda x: x['name'], reverse=True)) +
             '</div></section>')

    o.append('<nav class="tabs glass">' + ''.join(
      f'<button class="{"sel" if k=="Home" else ""}" type="button">{icon(v)}<span>{k}</span></button>'
      for k, v in [('Home','home'),('Cameras','videocam'),('Lab','monitoring'),
                   ('Money','account_balance_wallet'),('Ask','chat_bubble')]) + '</nav>')
    return '\n'.join(o)

if __name__ == '__main__':
    css = io.open('/home/agent/casa/tools/design/dir_c.css').read()
    img = base64.b64encode(open('/home/agent/casa/web/assets/backdrop.jpg','rb').read()).decode()
    css = css.replace('__BG__', f'data:image/jpeg;base64,{img}')
    for name, eve in [('c_day', False), ('c_eve', True)]:
        io.open(f'/tmp/{name}.html','w').write(
          '<!doctype html><html lang="en"><head><meta charset="utf-8">'
          '<meta name="viewport" content="width=device-width,initial-scale=1">'
          f'<title>Casa Home</title><style>{css}</style></head>'
          f'<body class="{"eve" if eve else "day"}">{build(eve)}</body></html>')
        print(f'  {name}.html')
