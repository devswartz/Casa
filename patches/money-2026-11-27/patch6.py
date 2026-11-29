import io

def edit(path, pairs):
    s = io.open(path, encoding="utf-8").read()
    for old, new, label in pairs:
        assert s.count(old) == 1, "%s: not found/not unique: %s" % (path, label)
        s = s.replace(old, new)
    io.open(path, "w", encoding="utf-8").write(s)
    print("patched", path)

# ------------------------------------------------------------- upstreams.ts
edit("/opt/casa/src/upstreams.ts", [
(
"""const sureHeaders = () => ({ 'X-Api-Key': env.sureKey });""",
"""const sureHeaders = () => ({ 'X-Api-Key': env.sureKey });

/**
 * The one upstream call that writes. Sure wants the body nested under
 * `transaction`, and answers with the updated row — which is what gets
 * returned, so a caller can show what actually landed rather than what it
 * hoped for.
 */
async function sendJson<T>(
  url: string, method: string, body: unknown, headers: Record<string, string> = {},
): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`${method} ${url} -> ${res.status}${detail ? ` ${detail.slice(0, 200)}` : ''}`);
  }
  return (await res.json()) as T;
}""",
"sendJson"),
(
"""  transactions: (perPage = 25, page = 1) =>
    getJson<unknown>(
      `${env.sureUrl}/api/v1/transactions?per_page=${perPage}&page=${page}`,
      sureHeaders(),
    ),
};""",
"""  transactions: (perPage = 25, page = 1) =>
    getJson<unknown>(
      `${env.sureUrl}/api/v1/transactions?per_page=${perPage}&page=${page}`,
      sureHeaders(),
    ),
  categories: () =>
    getJson<unknown>(`${env.sureUrl}/api/v1/categories?per_page=100`, sureHeaders()),
  /** `null` clears the category. Sure locks the attribute on write, so a rule
   *  will not later overwrite a choice a person made by hand. */
  setCategory: (id: string, categoryId: string | null) =>
    sendJson<{ category?: { id: string; name: string } | null }>(
      `${env.sureUrl}/api/v1/transactions/${encodeURIComponent(id)}`,
      'PATCH',
      { transaction: { category_id: categoryId } },
      sureHeaders(),
    ),
};""",
"sure client"),
])

# ------------------------------------------------------------------ money.ts
edit("/opt/casa/src/money.ts", [
(
"interface Row { name: string; value: string; sub?: string; pct?: number; state?: State; head?: boolean; go?: string }",
"interface Row { name: string; value: string; sub?: string; pct?: number; state?: State; head?: boolean; go?: string; txn?: string }",
"Row.txn"),
(
"""  /** One entry per spending category, keyed by the slug its row links to. */
  categories: Record<string, { name: string; label: string; total: string; count: number; rows: Row[] }>;""",
"""  /** One entry per spending category, keyed by the slug its row links to. */
  categories: Record<string, { name: string; label: string; total: string; count: number; rows: Row[] }>;
  /** Every category a transaction can be moved to, for the picker. */
  picker: { id: string; name: string }[];""",
"Money.picker"),
(
"""  const [accRes, txns] = await Promise.all([
    sure.accounts() as Promise<{ accounts?: Account[] }>,
    since(startISO).catch(() => [] as Txn[]),
  ]);""",
"""  const [accRes, txns, catRes] = await Promise.all([
    sure.accounts() as Promise<{ accounts?: Account[] }>,
    since(startISO).catch(() => [] as Txn[]),
    // Only needed for the picker, so a failure here costs the ability to
    // recategorise, not the page.
    (sure.categories() as Promise<{ categories?: { id: string; name: string }[] }>)
      .catch(() => ({ categories: [] })),
  ]);
  const picker = (catRes.categories ?? [])
    .map((c) => ({ id: c.id, name: c.name }))
    .sort((a, b) => a.name.localeCompare(b.name));""",
"fetch categories"),
(
"""  /** One transaction as a row: who, then when and where, then how much. */
  const txnRow = (t: Txn): Row => ({
    name: t.merchant?.name ?? t.name,""",
"""  /** One transaction as a row: who, then when and where, then how much. The
   *  id rides along so a tap can move it to another category. */
  const txnRow = (t: Txn): Row => ({
    txn: t.id,
    name: t.merchant?.name ?? t.name,""",
"txnRow id"),
(
"""    categories,
    spend: cats.length""",
"""    categories,
    picker,
    spend: cats.length""",
"picker in payload"),
])

# ----------------------------------------------------------------- routes.ts
edit("/opt/casa/src/routes.ts", [
(
"""  // ------------------------------------------------------------- devices ---""",
"""  /**
   * Move one transaction to another category (or to none).
   *
   * The only write this app makes against Sure, so it is deliberately narrow:
   * a transaction id and a category id, nothing else about the transaction can
   * be changed from here. Same `finance` gate as every other Money call, and
   * the state-changing-request header check in server.ts applies on top.
   *
   * Sure has no API for creating rules — `config/routes.rb` exposes rules as
   * read-only — so this changes THIS transaction and nothing about the next
   * one from the same merchant. The UI says so.
   */
  app.post<{ Params: { id: string }; Body: { category_id?: string | null } }>(
    '/api/v1/finance/transactions/:id/category',
    async (req, reply) => {
      const p = gate(req, reply, 'finance');
      if (!p) return;
      if (!sure.enabled()) return notFound(reply);
      const id = String(req.params.id ?? '');
      if (!/^[0-9a-fA-F-]{36}$/.test(id)) {
        return reply.code(400).send({ error: 'a transaction id is required' });
      }
      const categoryId = req.body?.category_id ? String(req.body.category_id) : null;
      try {
        const out = await sure.setCategory(id, categoryId);
        audit.log({
          user: p.user, role: p.role, device: p.device, source: 'ui',
          method: 'POST /api/v1/finance/transactions/:id/category',
          target: `transaction ${id} -> ${out.category?.name ?? 'no category'}`,
          decision: 'allow',
        });
        return { ok: true, category: out.category ?? null };
      } catch (e) {
        audit.log({
          user: p.user, role: p.role, device: p.device, source: 'ui',
          method: 'POST /api/v1/finance/transactions/:id/category',
          target: `transaction ${id}`, decision: 'deny',
        });
        return reply.code(502).send({ error: String((e as Error).message) });
      }
    },
  );

  // ------------------------------------------------------------- devices ---""",
"category write route"),
])
