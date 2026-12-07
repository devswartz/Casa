import sys; import os; sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import io,contextlib
with contextlib.redirect_stdout(io.StringIO()):
    from main import *
import numpy as np
for a,k in (('work',1796832000),('personal',1796983200)):
    U=usage(a,False,SINCE); tot=Cum(U); pk=Cum(U,lambda u:u['wu'] if peak(u['ts']) else 0)
    rs=sorted([r for r in readings(a) if r['r7']==k],key=lambda r:r['ts'])
    # 5h and 7d increments over same segments (>=60 min apart)
    S5=[];prev=rs[0]
    for r in rs[1:]:
        if r['ts']-prev['ts']>=60*60_000:
            S5.append(dict(w=tot(prev['ts'],r['ts']),p=pk(prev['ts'],r['ts']),d7=(r['u7']-prev['u7'])*100,
                           d5=(r['u5']-prev['u5'])*100 if r['r5']==prev['r5'] else None)); prev=r
    b,se,res=fit0([[x['w']-x['p'],x['p']] for x in S5],[x['d7'] for x in S5])
    print(f"{a} 7d meter, {len(S5)} 1h+ segments: off-peak 1%={1/b[0]:.2f}wu (±{se[0]/b[0]*100:.0f}%), peak 1%={1/b[1]:.2f}wu (±{se[1]/b[1]*100:.0f}%), peak cost x{b[1]/b[0]:.2f}")
    T=[x for x in S5 if x['d5'] is not None and x['w']>1]
    b,se,res=fit0([[x['w']-x['p'],x['p']] for x in T],[x['d5'] for x in T])
    print(f"{a} 5h meter, same segments ({len(T)}): off-peak 1%={1/b[0]:.3f}wu (±{se[0]/b[0]*100:.0f}%), peak 1%={1/b[1]:.3f}wu (±{se[1]/b[1]*100:.0f}%), peak cost x{b[1]/b[0]:.2f}")
    # ratio d5/d7 in peak-dominant vs offpeak-dominant segments
    for lab,f in (('peak>80%',lambda x:x['p']>0.8*x['w']),('peak<5%',lambda x:x['p']<0.05*x['w'])):
        s=[x for x in T if f(x)]
        if s: print(f"   {lab}: n={len(s)} sum d5={sum(x['d5'] for x in s):.0f} sum d7={sum(x['d7'] for x in s):.0f} -> 5h%/7d% = {sum(x['d5'] for x in s)/max(sum(x['d7'] for x in s),1):.2f}, wu={sum(x['w'] for x in s):.0f}")
