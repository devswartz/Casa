# Money tab patches — 2026-11-27

Every change the Money work made, as small idempotent Python scripts with
asserted anchors. They are kept because this tree has twice been overwritten
by a parallel session working from an older copy, taking the whole Money
feature set with it. A diff cannot be replayed onto a tree that has moved on;
an anchored patch either applies cleanly or fails loudly.

Replay, in this order, from inside CT117:

    for p in patch_money patch2 patch3 patch4 patch5 patch6 patch7 \
             patch9 patch10 patch11a patch11b patch12 patch13; do
      python3 /opt/casa/patches/money-2026-11-27/$p.py || break
    done

Then `docker compose build api && docker compose up -d api`.

If an anchor fails on an import line, check whether the tree's `?v=NN` asset
version has moved and bump it in the scripts first — that was the only
adaptation needed on 2026-11-29.

Before rebuilding into a tree someone else has been editing, check that the
running image was built from the current source, or you will ship their
unfinished work:

    docker image inspect casa-api:local --format '{{.Created}}'
    find src web -type f -printf '%T+ %p\n' | sort | tail -1

What this restores: the investment-account filter (brokerage legs are not
household spending), the honest "no change in Nd" account label, clickable
spending categories, the per-transaction category picker and its write route,
the liquid-assets figure, and the six top-of-page breakdowns.
