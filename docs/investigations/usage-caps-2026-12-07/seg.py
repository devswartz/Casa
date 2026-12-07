import sys, bisect, statistics as S; import os; sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
from load import *
from main import Cum, fit0, H, SINCE
import numpy as np
def segs(a, gap=45):
    U=usage(a,False,SINCE)
    feats={'opus':lambda u:u['wu'] if u['fam']=='opus' else 0,'sonnet':lambda u:u['wu'] if u['fam']=='sonnet' else 0,'haiku':lambda u:u['wu'] if u['fam'] in('haiku','other','fable') else 0,
           'out':lambda u:u['parts'].get('out',0)+u['parts'].get('in',0),'cr':lambda u:u['parts'].get('cr',0),'cw':lambda u:u['parts'].get('cw',0),
           'all':lambda u:u['wu'],'peak':lambda u:u['wu'] if peak(u['ts']) else 0}
    C={k:Cum(U,f) for k,f in feats.items()}
    R=[r for r in readings(a) if r['u5'] is not None and r['r5']]
    byw=collections.defaultdict(list)
    for r in R: byw[r['r5']].append(r)
    out=[]
    for k,rs in byw.items():
        rs.sort(key=lambda r:r['ts']); prev=None
        for r in rs:
            if prev is None: prev=r; continue
            if r['ts']-prev['ts']>=gap*60_000:
                d={f:C[f](prev['ts'],r['ts']) for f in feats}; d['du']=(r['u5']-prev['u5'])*100; d['t']=prev['ts']; d['acct']=a
                out.append(d); prev=r
    return out,U
for a in ('work','personal'):
    X,U=segs(a)
    X=[x for x in X if x['all']>0.5 or x['du']>0]
    tw=sum(u['wu'] for u in U if u['ts']>=1796100000000)
    mix=collections.Counter(); part=collections.Counter()
    for u in U:
        if u['ts']<1796100000000: continue
        mix[u['fam']]+=u['wu']
        for p,v in u['parts'].items(): part[p]+=v
    print(f"\n== {a}: {len(X)} segments; since 12-01 total {tw:.0f} wu; model mix",{k:round(v/tw,3) for k,v in mix.items()},'parts',{k:round(v/tw,3) for k,v in part.items()})
    y=[x['du'] for x in X]
    for name,cols in (('all',['all']),('off/peak',['all','peak']),('by model',['opus','sonnet','haiku']),('by token type',['out','cr','cw'])):
        if name=='off/peak':
            M=[[x['all']-x['peak'],x['peak']] for x in X]; lab=['offpeak','peak']
        else: M=[[x[c] for c in cols] for x in X]; lab=cols
        b,se,r=fit0(M,y)
        print(f"  {name:14s}", ', '.join(f"{l}: 1%={1/bb:.3f}wu (±{s/abs(bb)*100:.0f}%)" if bb>0 else f"{l}: slope {bb:.3f}±{s:.3f}" for l,bb,s in zip(lab,b,se)), f" resid sd {np.std(r):.2f}")
    # weekday-peak vs weekday-off vs weekend, by ratio of sums
    grp=collections.defaultdict(lambda:[0,0,0])
    for x in X:
        d=chi(x['t'])
        g='weekend' if d.weekday()>=5 else ('weekday PEAK 7-13 CT' if x['peak']>0.5*x['all'] else 'weekday off-peak')
        grp[g][0]+=x['all']; grp[g][1]+=x['du']; grp[g][2]+=1
    print('  ratio of sums wu per 1%:',{g:(v[2],round(v[0]/v[1],3)) for g,v in grp.items() if v[1]>0})
