import sys; import os; sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
import io,contextlib
with contextlib.redirect_stdout(io.StringIO()):
    from main import *
for a in ('work','personal'):
    U=usage(a,False,SINCE); tot=Cum(U)
    R=[r for r in readings(a) if r['u5'] is not None and r['r5']]
    byw=collections.defaultdict(list)
    for r in R: byw[r['r5']].append(r)
    agg=collections.defaultdict(lambda:[0,0,0])
    for k,rs in byw.items():
        rs.sort(key=lambda r:r['ts']); prev=None
        for r in rs:
            if prev is None: prev=r; continue
            if r['ts']-prev['ts']>=20*60_000:
                d=chi(prev['ts'])
                if r['ts']-prev['ts']<=90*60_000:
                    key=('wkday' if d.weekday()<5 else 'wkend', d.hour)
                    agg[key][0]+=tot(prev['ts'],r['ts']); agg[key][1]+=(r['u5']-prev['u5'])*100; agg[key][2]+=1
                prev=r
    for g in ('wkday','wkend'):
        print(a,g,' '.join(f"{h:02d}:{v[0]/v[1]:.2f}({v[2]})" for (gg,h),v in sorted(agg.items()) if gg==g and v[1]>=3))
