import sys, bisect, statistics as S; import os; sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
from load import *
import numpy as np
H=3600_000
VAR=sys.argv[1] if len(sys.argv)>1 else 'stored'
SINCE=1796000000000-8*86400_000
def rows_for(a):
    if VAR=='stored': return usage(a,False,SINCE)
    if VAR=='casa': return usage(a,True,SINCE)
    if VAR=='ct105-personal':
        # ct105 non-casa sessions re-attributed to personal
        out=[]
        for acc in ('work','personal'):
            for u in usage(acc,False,SINCE):
                if not u['casa'] and u['runner']=='ct105': 
                    if a=='personal': out.append(u)
                elif acc==a: out.append(u)
        return sorted(out,key=lambda u:u['ts'])
class Cum:
    def __init__(s,U,key=lambda u:u['wu']):
        s.T=[u['ts'] for u in U]; s.C=[0.0]
        for u in U: s.C.append(s.C[-1]+key(u))
    def __call__(s,t0,t1): return s.C[bisect.bisect_right(s.T,t1)]-s.C[bisect.bisect_right(s.T,t0)]
def fit0(X,y):
    X=np.array(X,float); y=np.array(y,float)
    b,res,rk,sv=np.linalg.lstsq(X,y,rcond=None)
    r=y-X@b; n,k=X.shape
    s2=(r@r)/max(n-k,1); cov=s2*np.linalg.inv(X.T@X)
    return b, np.sqrt(np.diag(cov)), r
print('VARIANT',VAR)
for a in ('work','personal'):
    U=rows_for(a); tot=Cum(U)
    pk=Cum(U,lambda u:u['wu'] if peak(u['ts']) else 0)
    R=[r for r in readings(a) if r['u5'] is not None and r['r5']]
    byw=collections.defaultdict(list)
    for r in R: byw[r['r5']].append(r)
    W=[]
    for k,rs in byw.items():
        rs.sort(key=lambda r:r['ts']); st=k*1000-5*H; last=rs[-1]
        if rs[0]['ts']-st>30*60_000 and rs[0]['u5']>0.02: continue   # window began before logging
        w=tot(st-1,last['ts']); p=pk(st-1,last['ts'])
        W.append(dict(st=st,u=last['u5']*100,w=w,p=p,o=w-p,n=len(rs)))
    G=[x for x in W if x['u']>=15]
    print(f'\n=== {a}: {len(W)} usable 5h windows, {len(G)} with >=15% used')
    # (1) through origin, single cap
    b,se,r=fit0([[x['w']] for x in G],[x['u'] for x in G])
    print(f" single fit: 1% = {1/b[0]:.3f} wu  (cap5 = {100/b[0]:.1f} wu, se of slope {se[0]/b[0]*100:.1f}%), resid sd {np.std(r):.1f} pts")
    # (2) with intercept (outside usage)
    b2,se2,r2=fit0([[x['w'],1] for x in G],[x['u'] for x in G])
    print(f" with intercept: cap5 = {100/b2[0]:.1f} wu, intercept {b2[1]:.1f}±{se2[1]:.1f} pts of unseen use per window")
    # (3) peak / off-peak split
    b3,se3,r3=fit0([[x['o'],x['p']] for x in G],[x['u'] for x in G])
    print(f" off-peak cap5 = {100/b3[0]:.1f} wu (slope ±{se3[0]/b3[0]*100:.0f}%), peak cap5 = {100/b3[1]:.1f} wu (slope ±{se3[1]/b3[1]*100:.0f}%), peak/offpeak cost ratio {b3[1]/b3[0]:.2f}")
    np_=sum(1 for x in G if x['p']/x['w']>0.5); print(f"  windows mostly peak: {np_}, mostly off-peak: {len(G)-np_}")
    # ratios per window
    rat=[x['w']/x['u'] for x in G]
    print(f" per-window wu per 1%: median {S.median(rat):.3f}, IQR {np.percentile(rat,25):.3f}-{np.percentile(rat,75):.3f}")
    # by day of week (window start, CT) and by weekday/weekend
    for lab,f in (('weekday',lambda x:chi(x['st']).weekday()<5),('weekend',lambda x:chi(x['st']).weekday()>=5)):
        s=[x for x in G if f(x)]
        if s: print(f"  {lab}: n={len(s)} median wu/1% {S.median([x['w']/x['u'] for x in s]):.3f}")
    dd=collections.defaultdict(list)
    for x in G: dd[chi(x['st']).strftime('%a')].append(x['w']/x['u'])
    print('  by day:',{k:(len(v),round(S.median(v),3)) for k,v in dd.items()})
    pkw=[x['w']/x['u'] for x in G if x['p']/x['w']>0.5]; opw=[x['w']/x['u'] for x in G if x['p']/x['w']<=0.05]
    print(f"  mostly-peak windows wu/1%: {[round(v,2) for v in pkw]}\n  pure off-peak windows wu/1%: {[round(v,2) for v in opw]}")
    # unseen use: windows where casa saw ~nothing but util rose
    ghost=[(chi(x['st']).strftime('%a %m-%d %H:%M'),x['u'],round(x['w'],1)) for x in W if x['u']>0 and x['w']<1]
    print('  util with ~no casa usage (unseen use):',ghost)
    # bins by hour-of-day: increments between consecutive readings >=20min apart within window
    inc=[]
    for k,rs in byw.items():
        rs.sort(key=lambda r:r['ts']); prev=None
        for r in rs:
            if prev is None: prev=r; continue
            if r['ts']-prev['ts']>=45*60_000:
                inc.append(dict(t=prev['ts'],du=(r['u5']-prev['u5'])*100,w=tot(prev['ts'],r['ts'])))
                prev=r
    hh=collections.defaultdict(lambda:[0,0,0])
    for x in inc:
        if x['w']<2: continue
        h=chi(x['t']).hour//3*3; hh[h][0]+=x['w']; hh[h][1]+=x['du']; hh[h][2]+=1
    print('  by 3h slot of day (CT) [n segments, wu per 1%]:',{f'{h:02d}':(v[2],round(v[0]/v[1],3) if v[1]>0 else None) for h,v in sorted(hh.items())})
    globals()['W_'+a]=W
