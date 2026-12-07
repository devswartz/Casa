import sys, bisect; import os; sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
from load import *
H=3600_000
casa_only = len(sys.argv)>1 and sys.argv[1]=='casa'
for a in ('work','personal'):
    U=usage(a, casa_only, since=1796000000000)
    T=[u['ts'] for u in U]; C=[0]
    for u in U: C.append(C[-1]+u['wu'])
    def cum(t0,t1):
        return C[bisect.bisect_right(T,t1)]-C[bisect.bisect_left(T,t0)]
    R=[r for r in readings(a) if r['u5'] is not None and r['r5']]
    byw=collections.defaultdict(list)
    for r in R: byw[r['r5']].append(r)
    print(f'== {a} {"casa-only" if casa_only else "all attributed"}')
    print(' window(start CT)        n   u5_last  wu_in_win   wu/% (last)  wu before first reading  peak share')
    for k in sorted(byw):
        rs=sorted(byw[k],key=lambda r:r['ts']); st=k*1000-5*H
        last=rs[-1]; w=cum(st,last['ts'])
        wfirst=cum(st,rs[0]['ts'])
        # peak share of wu
        pw=sum(u['wu'] for u in U if st<=u['ts']<=last['ts'] and peak(u['ts']))
        ratio = w/(last['u5']*100) if last['u5']>0 else float('nan')
        print(f" {chi(st).strftime('%a %m-%d %H:%M')}  {len(rs):5d}  {last['u5']:.2f}   {w:9.1f}   {ratio:9.2f}   first_u5={rs[0]['u5']:.2f} wu0={wfirst:7.1f}   {pw/w if w else 0:.2f}")
