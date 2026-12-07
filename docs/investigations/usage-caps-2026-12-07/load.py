import sqlite3, collections, datetime as dt
from zoneinfo import ZoneInfo
CHI=ZoneInfo('America/Chicago')
c=sqlite3.connect('file:/tmp/usagecaps/casa.db?mode=ro',uri=True)
W={r[0]:r[1:] for r in c.execute('select model,input,output,cache_read,write_5m,write_1h from claude_usage_weights')}
def wfor(m):
    best=None
    for k in W:
        if m.startswith(k) and (best is None or len(k)>len(best)): best=k
    if best: return W[best]
    if 'opus' in m: return W['claude-opus-5']
    if 'sonnet' in m: return W['claude-sonnet-5']
    if 'haiku' in m: return W['claude-haiku-4-5']
    return None
def fam(m):
    for f in ('opus','sonnet','haiku','fable'):
        if f in m: return f
    return 'other'
def wu(r):
    m,i,o,cr,cw,h,f5=r
    w=wfor(m)
    if not w: return 0,{}
    wi,wo,wc,w5,w1=w
    if h is None and f5 is None: write=cw*wi*w1
    else:
        hh=h or 0; mm=f5 or 0; rest=max(0,cw-hh-mm); write=(hh+rest)*wi*w1+mm*wi*w5
    p={'in':i*wi/1e6,'out':o*wo/1e6,'cr':cr*wc/1e6,'cw':write/1e6}
    return sum(p.values()),p
def usage(account, casa_only=False, since=0):
    q='''select u.ts,u.model,u.input,u.output,u.cache_read,u.cache_write,u.cw_1h,u.cw_5m,(s.id is not null) casa,u.runner
         from claude_usage u left join claude_sessions s on s.id=u.session_id where u.account=? and u.ts>=? order by u.ts'''
    out=[]
    for r in c.execute(q,(account,since)):
        if casa_only and not r[8]: continue
        t,p=wu(r[1:8])
        out.append(dict(ts=r[0],model=r[1],fam=fam(r[1]),wu=t,parts=p,tok=dict(i=r[2],o=r[3],cr=r[4],cw=r[5]),casa=r[8],runner=r[9]))
    return out
def readings(account):
    rows=c.execute('''select ts,five_hour_util,five_hour_resets,seven_day_util,seven_day_resets,status,type,runner,session_id from claude_ratelimits
       where account=? order by ts''',(account,)).fetchall()
    return [dict(ts=r[0],u5=r[1],r5=r[2],u7=r[3],r7=r[4],status=r[5],type=r[6],runner=r[7],sid=r[8]) for r in rows]
def chi(ms): return dt.datetime.fromtimestamp(ms/1000,CHI)
def peak(ms):
    d=dt.datetime.fromtimestamp(ms/1000,ZoneInfo('America/Los_Angeles'))
    return d.weekday()<5 and 5<=d.hour<11
