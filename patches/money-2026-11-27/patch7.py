import io

def edit(path, pairs):
    s = io.open(path, encoding="utf-8").read()
    for old, new, label in pairs:
        assert s.count(old) == 1, "%s: not found/not unique: %s" % (path, label)
        s = s.replace(old, new)
    io.open(path, "w", encoding="utf-8").write(s)
    print("patched", path)

# -------------------------------------------------------------- index.html
edit("/opt/casa/web/index.html", [
(
"""<script type="module" src="/assets/app.js?v=21"></script>""",
"""<div id="pick" class="sheet pick" hidden>
  <div class="card">
    <h3 id="pick-title"></h3>
    <p id="pick-note"></p>
    <ul id="pick-list" class="rows"></ul>
    <div class="acts"><button id="pick-no" class="no" type="button">Cancel</button></div>
  </div>
</div>
<script type="module" src="/assets/app.js?v=21"></script>""",
"pick overlay"),
])

# ----------------------------------------------------------------- parts.js
edit("/opt/casa/web/assets/parts.js", [
(
""" * A list of rows. A row with `head` is a heading, not a row; `pct` draws a
 * bar under the name; `img` puts a thumbnail in front of it.
 */""",
""" * A list of rows. A row with `head` is a heading, not a row; `pct` draws a
 * bar under the name; `img` puts a thumbnail in front of it; `go` makes it
 * open a route, and `txn` makes it a transaction something can be done to.
 */""",
"rowsHtml doc"),
(
"""    : `<li class="${r.state || ''}"${r.go ? ` data-go="${esc(r.go)}"` : ''}>""",
"""    : `<li class="${r.state || ''}"${r.go ? ` data-go="${esc(r.go)}"` : ''}${r.txn ? ` data-txn="${esc(r.txn)}"` : ''}>""",
"rowsHtml txn"),
])

# ---------------------------------------------------------------- styles.css
edit("/opt/casa/web/assets/styles.css", [
(
""".rows li[data-go]{cursor:pointer}""",
""".rows li[data-go],.rows li[data-txn]{cursor:pointer}
.rows li[data-txn]:active{transform:scale(.995);background:rgba(255,255,255,.045)}""",
"pressable txn rows"),
(
""".sheet .yes{background:#c0392b;color:#fff}""",
""".sheet .yes{background:#c0392b;color:#fff}
/* The picker is the same sheet with a scrolling list where the message goes,
   so a list of twenty-odd categories cannot push the Cancel button off the
   bottom of a phone. */
.sheet.pick .card{display:flex;flex-direction:column;max-height:78vh}
.sheet.pick #pick-list{flex:1;min-height:0;overflow-y:auto;margin:14px 0 0;
  background:rgba(12,16,22,.55);-webkit-overflow-scrolling:touch}
.sheet.pick #pick-list li{cursor:pointer}
.sheet.pick #pick-list li:active{background:rgba(255,255,255,.07)}
.sheet.pick .acts{margin-top:12px}""",
"pick styles"),
])

# ------------------------------------------------------------------- app.js
edit("/opt/casa/web/assets/app.js", [
(
"""function confirmSheet({ title, body, yes = 'Confirm', onYes }) {""",
"""/**
 * A sheet that asks "which one", rather than "are you sure". Its own overlay,
 * not confirmSheet's, because that one's card has a fixed shape and this one
 * needs a scrolling list in the middle of it.
 */
function pickSheet({ title, note, options, onPick }) {
  $('pick-title').textContent = title;
  $('pick-note').textContent = note || '';
  $('pick-note').hidden = !note;
  $('pick-list').innerHTML = options.map((o) =>
    `<li data-pick="${esc(o.id)}"><span class="rn"><b>${esc(o.name)}</b></span></li>`).join('');
  $('pick').hidden = false;
  $('pick-list').onclick = (ev) => {
    const li = ev.target.closest('[data-pick]');
    if (!li) return;
    $('pick').hidden = true;
    onPick(li.dataset.pick);
  };
  $('pick-no').onclick = () => { $('pick').hidden = true; };
}

function confirmSheet({ title, body, yes = 'Confirm', onYes }) {""",
"pickSheet"),
(
"""async function renderMoney(sub) {""",
"""/**
 * Move one transaction to another category. Sure's API has no way to create a
 * rule, so this is a one-off correction and the sheet says as much rather than
 * letting the next month's charge come as a surprise.
 */
function recategorise(id, label) {
  const cats = MONEY.data?.picker || [];
  if (!cats.length) return;
  pickSheet({
    title: label,
    note: 'Applies to this transaction only — it does not teach Sure a rule, '
      + 'so the next charge from here still needs sorting.',
    options: [...cats, { id: '', name: 'No category' }],
    onPick: async (categoryId) => {
      const r = await api(`/api/v1/finance/transactions/${encodeURIComponent(id)}/category`, {
        method: 'POST', body: JSON.stringify({ category_id: categoryId || null }),
      });
      // Every total on the page moves with this, so nothing is patched in
      // place: the month is fetched again and redrawn from the server's shape.
      MONEY.data = null;
      if (!r.ok) MONEY.err = `That change did not stick (${r.status}).`;
      renderMoney(String(S.route).split('/')[1] || null);
    },
  });
}

async function renderMoney(sub) {""",
"recategorise"),
(
"""    const go = ev.target.closest('[data-go]');
    if (go) location.hash = go.dataset.go;
  };""",
"""    const go = ev.target.closest('[data-go]');
    if (go) return location.hash = go.dataset.go;
    const tx = ev.target.closest('[data-txn]');
    if (tx) recategorise(tx.dataset.txn, tx.querySelector('.rn b')?.textContent || 'This transaction');
  };""",
"txn click"),
(
"""  if (S.view === 'money') paint();
}""",
"""  // A category that has just been emptied out has no page left to show.
  if (sub && MONEY.data && MONEY.data.categories && !MONEY.data.categories[sub]) {
    return void (location.hash = 'money');
  }
  if (S.view === 'money') paint();
}""",
"empty category"),
])
