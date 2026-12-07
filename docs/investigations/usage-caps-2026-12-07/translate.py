import sys; import os; sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
from load import *
for a in ('work','personal'):
    U=[u for u in usage(a,False,1796100000000)]
    wu=sum(u['wu'] for u in U); n=len(U)
    tk={k:sum(u['tok'][k] for u in U) for k in ('i','o','cr','cw')}
    ttot=sum(tk.values())
    print(a,f"since 12-01: {n} replies, {wu:.0f} wu, {wu/n*1000:.1f} mwu/reply; tokens M:",{k:round(v/1e6,1) for k,v in tk.items()},f"total {ttot/1e6:.0f}M -> {ttot/wu/1e6:.2f}M tokens per wu; output {tk['o']/wu/1e3:.1f}k per wu")
