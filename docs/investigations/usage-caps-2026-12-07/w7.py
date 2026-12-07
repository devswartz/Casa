import sys; import os; sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import io,contextlib
with contextlib.redirect_stdout(io.StringIO()):
    from main import *
import numpy as np
for a in ('work','personal'):
    U=usage(a,False,SINCE-14*86400_000); tot=Cum(U)
    casaonly=Cum([u for u in U if u['casa']])
    R=[r for r in readings(a) if r['u7'] is not None and r['r7']]
    byw=collections.defaultdict(list)
    for r in R: byw[r['r7']].append(r)
    for k in sorted(byw):
        rs=sorted(byw[k],key=lambda r:r['ts']); st=k*1000-7*86400_000
        print(f"\n== {a} 7d window {chi(st):%a %m-%d %H:%M} -> {chi(k*1000):%a %m-%d %H:%M} CT, {len(rs)} readings")
        # sample points every ~12h
        pts=[]; last=-1e18
        for r in rs:
            if r['ts']-last>=6*H: pts.append(r); last=r['ts']
        pts.append(rs[-1])
        for r in pts:
            w=tot(st-1,r['ts']); pk=tot  # 
            print(f"   {chi(r['ts']):%a %m-%d %H:%M}  u7={r['u7']*100:4.0f}%  wu since start={w:7.1f}  (casa-session only {casaonly(st-1,r['ts']):7.1f})  wu per 1% = {w/(r['u7']*100) if r['u7']>0 else float('nan'):.2f}")
        # fit increments (from first reading) to avoid pre-window unknowns
        x=[tot(rs[0]['ts'],r['ts']) for r in rs]; y=[(r['u7']-rs[0]['u7'])*100 for r in rs]
        if max(y)>5:
            b,se,res=fit0([[xx,1] for xx in x],y)
            print(f"   increment fit since first reading: 1% = {1/b[0]:.2f} wu (±{se[0]/b[0]*100:.1f}%) -> cap7 ~ {100/b[0]:.0f} wu; resid sd {np.std(res):.2f} pts")
            # ratio to 5h
