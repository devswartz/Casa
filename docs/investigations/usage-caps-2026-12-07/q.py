import sqlite3,sys
c=sqlite3.connect('file:/tmp/usagecaps/casa.db?mode=ro',uri=True)
for q in sys.argv[1:]:
    cur=c.execute(q); print([d[0] for d in cur.description])
    for r in cur.fetchall(): print(r)
    print()
