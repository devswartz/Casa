# casa-vault: vault access for agents

Devon's decision (2026-12-14): every casa team on every runner (ct105, homepc,
workpc) may READ the whole vault, through Casa. **No vault master password or
API key is ever placed on a PC.** casa on CT117 holds the only login and does
the decryption; runners and sessions only ever see the one value they asked for.

Added 2026-12-16 (Devon's request): agents may also **create** login items and
**change the items casa-vault itself created** (`casa-vault add` / `set`,
managers `mcp__casa__vault_add`). Never delete, never touch a human-made item.
Writing uses its own login file and is off until that file exists; see
[Writing](#writing-casa-vault-add--set).

## Who can use it, and how

| Who | How | Sees |
|---|---|---|
| Managers (no shell) | `mcp__casa__vault_search {query}` | ids, names, types, usernames, folders. **Never a value** (a tool result lands in the transcript). |
| Managers (no shell) | `mcp__casa__vault_add {name, username?, uri?, notes?, folder?, length?}` | creates a login with a password **casa generates**; answers id and name only. |
| Workers, deploy workers | `casa-vault` in their shell (on PATH in every team session on every runner) | one value at a time, on stdout |

```
casa-vault search <words...>                 # id<TAB>name<TAB>type<TAB>username<TAB>folder, one per line
casa-vault get <name-or-id>                  # the item WITHOUT values: which fields it has
casa-vault get <name-or-id> --field <f>      # exactly that one value, nothing else
casa-vault status                            # configured / unlocked on casa, last error, is writing on
casa-vault add --name N [--username U] [--uri U] [--folder F] [--notes T | --notes-file F] SECRET
casa-vault set <name-or-id> [--name N] [--username U] [--uri U] [--folder F] [--notes T | --notes-file F] [SECRET]
#   SECRET = --password-stdin | --password-file <f> | --password-env <VAR> | --generate[=<len>]
```

Fields: `password`, `username`, `notes`, `totp` (the **current code**, like
`bw get totp`), `uri` (first), `uris` (all, one per line), `name`; cards:
`number`, `code`, `cardholder`, `exp_month`, `exp_year`, `brand`; SSH keys:
`private_key`, `public_key`, `fingerprint`; or **a custom field's name** (exact,
then a unique case-insensitive match; linked fields resolve).

**The rule: never print a secret into chat, a report, a brief or a log. Pipe
it straight into the file or command that needs it:**

```
casa-vault get "Router admin" --field password > ~/.config/thing/pass && chmod 600 ~/.config/thing/pass
PGPASSWORD="$(casa-vault get 2f1c… --field password)" psql -h db …
```

- A value is printed with no trailing newline (like `bw get`), unless stdout is a terminal.
- A NAME must match exactly (case-insensitive) and be unique. Otherwise the
  error lists the candidates with their ids; nothing is guessed.
- Exit codes: 0 found; 1 refused / not found / unreachable (the reason on
  stderr, nothing on stdout); 2 usage; 3 not available in this shell (not a
  casa team session started by a runner).
- The script writes nothing to disk; the session token goes to curl on stdin,
  never on a command line.

## Writing: casa-vault add / set

```
printf %s "$PW" | casa-vault add --name "Notivelo test user 3" --username qa3@example.test --uri https://staging.example --password-stdin
casa-vault add --name "Staging DB" --username app --password-file ./pw.txt --folder "Test accounts"
DB_PW=… casa-vault add --name "Throwaway DB" --password-env DB_PW
casa-vault add --name "New service login" --username svc --generate        # casa makes it; read it back with get --field password
casa-vault set <id> --generate                                            # rotate
casa-vault set <id> --username qa4 --notes ""                             # only what is given changes; "" clears
```

Output is `id: …`, `name: …`, where it went, and `password: stored | generated`.
**Never a value**, not even a generated one (read it with `get --field password`
and pipe it on).

The rules:

- **Secrets never on a command line** (it lands in the transcript): only
  `--password-stdin`, `--password-file`, `--password-env` (a variable of the
  calling shell) or `--generate`. `--password <x>` is refused with that reason.
  One trailing newline is dropped, so `echo "$PW" |` works.
- **add** creates a **login** item and is refused (409, with the existing id)
  when an item of that name already exists, human or not: a name stays usable
  with `get <name>` and a human item is never shadowed. No overwrite.
- **set** changes an item **only if casa-vault created it**: its id must be in
  casa's own record, `data/vault-created.json` on CT117 (written at every
  successful add; agents cannot write it). Every other item is refused (403
  `not_owned`) before anything is sent to the vault. Each created item also
  carries a text custom field `casa-vault` ("created by casa-vault for
  runner:… (worker · Project) on 2026-12-16") so a human can see where it came
  from; that field is only a label, the record is the authority (copying the
  field onto a human item does not make it changeable). A malformed record
  refuses every set until fixed.
- set keeps every field not given exactly as it was (the encrypted form is
  sent back untouched), puts a replaced password into the item's password
  history like a Bitwarden client does, and sends the revision it read
  (`lastKnownRevisionDate`), so a concurrent human edit makes the vault refuse
  rather than be overwritten.
- **No delete.** There is no route, CLI command or tool for it.
- Folders: `--folder` finds a folder by name (case-insensitive) or creates it.
  Bitwarden folders belong to a login, so this is the casa-vault login's
  folder; Devon sees the item in its **collection**, not in that folder.
- Rate limit: 10 writes a minute per session, 30 in total (separate from the
  lookups' limits). Audit: `vault.add` / `vault.set` with who, item id, item
  name and the NAMES of the fields given (`password: given|generated`), never a
  value; refusals with the reason.

### Where the encryption happens, and why (the design choice)

Bitwarden items are encrypted client-side with the organisation's (or the
account's) key. **casa on CT117 does it**, in the same `src/vault.ts` that
already decrypts: the worker's value travels shell → curl → the runner's
127.0.0.1 relay → casa (HTTPS, the runner's link bearer + the session's sid),
exactly the route lookups use in the other direction. The alternative,
encrypting in the CLI, would need the account key or organisation key on every
PC, which is precisely what "no vault credential on a PC" rules out, and would
make the team-session auth, rate limit and audit unenforceable. So writes reuse
the read path's auth (a casa TEAM session of the calling runner), and add only:
a POST relay route, a separate rate limit, an audit entry, and the ownership
record.

**What Vaultwarden demands of a write** (1.37.4 on CT107, found 2026-12-16 when
every add failed with 422): each cipher body carries `encryptedFor`, the
writing login's own user id (sync `profile.id`), even for organisation items;
without it Rocket cannot parse the body and answers a bare 422
(`{"error":{"code":422,"reason":…,"description":…}}`, the real reason only in
Vaultwarden's log: `docker logs vaultwarden` on CT107, "missing field
`encryptedFor`"); another user's id is 422 "Invalid user cipher". Org items go
to `POST /api/ciphers/create` as `{cipher, collectionIds}`, encrypted with the
organisation key. Errors from the vault are reported in its own words
(message, validation errors, the parser's reason), never the request.

### The writer is a separate login in a separate file

casa makes two `Vault` instances: the **reader** (`secrets/vault.json`,
constructed read-only: it refuses create/update even if called) and the
**writer** (`secrets/vault-write.json`, `CASA_VAULT_WRITE_CONFIG_FILE`). Each
logs in, syncs and locks on its own. **No `vault-write.json` = writing is off**:
add/set answer 503 with "writing to the vault is off on this server (no
secrets/vault-write.json)", `casa-vault status` says so, and every lookup works
exactly as before. Deleting the file turns writing off again (re-read at every
unlock; no restart).

Format: the same as `vault.json`, plus an optional `collection_id`:

```json
{
  "server": "https://vault.devswartz.com",
  "email": "claude-agent@devswartz.com",
  "password": "<that login's master password>",
  "client_id": "user.…",            "client_secret": "<optional API key, give both or neither>",
  "collection_id": "<optional: an organisation collection id, or \"personal\">"
}
```

Without `collection_id`, new items go into **the one collection the login may
edit** ("Can edit"). None, or several, is an error that lists them with ids and
names, so `collection_id` can be set. `"personal"` puts them in the login's own
vault (Devon would not see them unless he logs in as it). A collection the
login may only view is refused with the reason. A collection's permissions are
checked from the vault's own sync answer before anything is written; the vault
also enforces them server-side.

**State on 2026-12-16** (checked without reading any secret): CT117's
`secrets/vault.json` already logs in as `claude-agent@devswartz.com` (keys
`server`, `email`, `password`; no API key). That account is a **User** of the
one organisation with **"Can edit"** (not read-only, not manage) on its one
collection (`10eee3e0-…`), which holds all ~95 organisation items. So the login
Devon set up with write permission already exists, and new items would land in
that collection with no `collection_id` needed. (Hence also: the reader is NOT
read-only server-side today; casa's reader is read-only by construction only.)

### Turning writing on (Devon's step)

On CT117, as root, without the password passing through chat:

```
cd /opt/casa/secrets && install -m 600 -o 1000 -g 1000 vault.json vault-write.json
```

That reuses the existing claude-agent login for writing (same account, its own
file, so the two can diverge later: e.g. point `vault.json` at a view-only
`casa-reader` and keep `vault-write.json` on claude-agent). Or write a different
login's JSON there the same way as `vault.json` (`umask 077; cat > …`, then
`chown 1000:1000`, `chmod 600`). No restart or deploy is needed once the code
is deployed. Check from any team session: `casa-vault status` shows
`writing (add/set): on`, then `casa-vault add --name "casa-vault write test"
--generate`.

## How it works

```
worker shell ── casa-vault (bash + curl) ──► 127.0.0.1 relay in the runner        (per-session token)
                                              │ adds the runner's bearer + sid
                                              ▼
                       casa  POST /api/v1/vault/agent/{search,item,status,add,set} (CT117)
                                              │ reader login (vault.json) / writer login (vault-write.json),
                                              │ in memory while unlocked; all crypto here
                                              ▼
                       Vaultwarden  prelogin · connect/token · GET /api/sync       (CT107)
                                    writer only: POST /api/ciphers[/create] · PUT /api/ciphers/<id> · POST /api/folders
```

- **Auth** is the Library agent tools' model (`src/library-agent.ts`): the
  runner's own link bearer (`casarun1.<runner>.<secret>`) plus `sid`, which
  must be a casa TEAM session (manager, worker, deploy) of THAT runner. A
  wrong bearer is 404; a phone chat or another runner's session is 403 and an
  audited denial.
- **The relay** (`runner/src/vault.mjs`) listens on 127.0.0.1, on the same
  port after a restart (`relay-port` beside the runner's `config.jsonc`).
  Every team session's environment gets `CASA_VAULT_URL`, `CASA_VAULT_TOKEN`
  (one per session, derived from the runner's credential and the session id, so
  the same after a runner restart; refused once the session is finished) and the runner's own `bin/` directory (beside its
  `config.jsonc`) first on `PATH` (`;`-separated `Path` on Windows). At every
  start the runner copies `scripts/casa-vault` there, alone and with LF line
  endings, so a CRLF Windows checkout still runs; on Windows Claude Code's
  shell is Git Bash, which runs the same script with its own curl. The runner's bearer never enters a
  session. The relay keeps no cache and logs nothing that passes through it.
- **casa** (`src/vault.ts`) speaks Vaultwarden's HTTP API directly with
  node:crypto (the image has no `bw`): prelogin for the KDF (PBKDF2-SHA256 or
  Argon2id), the master key, a token (API key `client_credentials`, or the
  password grant), `/api/sync`, the account key (AES-256-CBC + HMAC, master
  key stretched with HKDF), the RSA private key, organisation keys, per-item
  keys. Names, usernames, URIs and folders are decrypted into an in-memory index
  for search; a secret field is decrypted only when asked for. The reader's only
  requests are prelogin, token and `GET /api/sync`; only the writer instance
  (see Writing) can create or update, never delete.
- **State**: in memory only. Re-synced when older than 60 s; **locked after
  10 min idle** (`CASA_VAULT_IDLE_MINUTES`): keys zeroed, index dropped, the
  next lookup unlocks again. A failed re-sync drops the old copy rather than
  serving it.
- **Audit**: every lookup goes to casa's audit log: who
  (`runner:<r>/<sid8> (<role> · <project>)`), `vault.search` with the query and
  hit count, `vault.item` / `vault.field` with the ref, item id, item name and
  field name. **Never a value.** Denials and failures are audited with the reason.
- **Rate limit**: 30 lookups a minute per session, 120 in total (429 with the reason).
- **Failures are visible**: unconfigured (503, names the file), unreachable,
  refused login, two-step login demanded, wrong master password (502), each with
  the reason. Never an empty list on error. No route echoes a password or token.

### Routes (agent-only, POST JSON, so no name lands in an access log)

| Route | Body | Answer |
|---|---|---|
| `POST /api/v1/vault/agent/status` | `{sid}` | `{configured, problem, unlocked, items, synced_at, idle_lock_seconds, last_error}` |
| `POST /api/v1/vault/agent/search` | `{sid, q}` | `{items:[{id,name,type,username,folder}], total, truncated}` (max 50) |
| `POST /api/v1/vault/agent/item` | `{sid, ref}` | the item without values: `{id,name,type,username,folder,uris,organization,revision_date,fields:[names]}` |
| `POST /api/v1/vault/agent/item` | `{sid, ref, field}` | `{id, name, field, value}` |
| `POST /api/v1/vault/agent/add` | `{sid, name, username?, password? \| generate?(true\|12-128), uri?, notes?, folder?}` | `{id, name, where, folder, password: given\|generated\|none}` |
| `POST /api/v1/vault/agent/set` | `{sid, ref, name?, username?, password? \| generate?, uri?, notes?, folder?}` (absent = unchanged, `""` clears) | `{id, name, changed:[field names]}` |

`status` also carries `write: {configured, problem, last_error}`.

Errors: `{error, reason}` (`ambiguous` and `not_found` add `matches`: ids and names).

## The server's credential (Devon / the deploy step; never in the repo)

casa reads **`/opt/casa/secrets/vault.json`** (mounted at `/secrets/vault.json`;
override with `CASA_VAULT_CONFIG_FILE`). It is re-read at every unlock, so
writing or fixing it needs no restart or deploy.

```json
{
  "server": "https://vault.devswartz.com",
  "email": "casa-reader@devswartz.com",
  "password": "<the reader account's master password>",
  "client_id": "user.xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  "client_secret": "<its API key secret>"
}
```

```
ssh root@192.168.12.151 'umask 077; cat > /opt/casa/secrets/vault.json' < vault.json   # from a private temp file
ssh root@192.168.12.151 'chown 1000:1000 /opt/casa/secrets/vault.json; chmod 600 /opt/casa/secrets/vault.json'
```

(The container runs as `node`, uid 1000, and the mount is read-only.) The
master password is always needed: it is what decrypts. `client_id` /
`client_secret` are optional but strongly preferred: the API-key login skips
two-step login and Vaultwarden's new-device e-mail checks, which the password
grant may hit (both are reported as `two_factor` / `new_device` with the reason). The password grant sends scope `api offline_access` and client `web`; the API-key grant scope `api` (Vaultwarden 1.37 rejects the other combination with "Scope (api) not supported"). Give both or neither.

### Creating the dedicated read-only reader (preferred)

Vaultwarden has no read-only *account*; read-only is a property of an
organisation membership. The vault's items today are in one organisation (the
account CT105's `bw` uses sees 90 items, all organisation items, in one
collection), so:

1. **Make the user.** Vaultwarden admin page (`https://vault.devswartz.com/admin`,
   admin token in Vaultwarden's config) → Users → *Invite User*:
   `casa-reader@devswartz.com` (any address Devon controls). Open the invite,
   create the account with a long random master password. Leave the KDF at its
   default. Do not turn on two-step login for it (or, if you do, the API key
   below still works).
2. **Give it read-only access to everything.** As an organisation owner: the
   organisation → Members → *Invite member* → that address, role **User**,
   collections: **every collection, "Can view"** (not "Can edit", not "Can
   manage"; leave "Hide passwords" off, or nothing useful can be read). Accept
   the invitation as the reader, then *Confirm* it as the owner (Members →
   ⋮ → Confirm).
3. **Its API key.** Log in to the web vault as the reader → Account settings →
   Security → Keys → *View API key*: `client_id` (`user.…`) and `client_secret`.
4. Write `secrets/vault.json` as above. Check from any team session:
   `casa-vault status` then `casa-vault search <something>`.

Notes:
- The reader sees what is in the organisation's collections. An item Devon
  keeps only in his **personal** vault is not visible until it is moved into
  the organisation ("whole vault" = everything shared there). New collections
  must be granted to the reader too.
- With this account in `vault.json`, the reader is read-only server-side as
  well ("Can view"); writing then needs its own "Can edit" login in
  `vault-write.json` (see Writing).
- To turn casa-vault off: delete `secrets/vault.json` (lookups then fail with
  "not configured", visibly). To rotate: change the reader's master password or
  API key, rewrite the file; the next unlock (at most 10 minutes idle away, or at
  once after a restart) uses it.
- Do **not** copy CT105's `/home/agent/.vw_credentials` into casa: that login is
  CT105's own and is not read-only.

## Tests

- `test/vault.test.mjs` (casa): a fake Vaultwarden serving data encrypted the
  way Bitwarden clients do it (PBKDF2 and Argon2id accounts, RSA-wrapped
  organisation key, per-item keys); unlock, search, item info without values,
  fields, TOTP, idle re-lock, re-sync, 401 re-login, every failure visible;
  routes: bearer + team session required, read-only surface, rate limit, and an
  audit that contains no value.
- `test/vault-write.test.mjs` (casa): the fake Vaultwarden keeps what casa
  writes, so the real decryption reads back what the real encryption wrote;
  collection choice and its errors, nothing plain on the wire, folders,
  duplicate names, set only on recorded items (a human item carrying a copied
  marker is refused before any request), unchanged fields kept, password
  history, no DELETE ever, the reader refuses to write, writing off = 503 with
  lookups unaffected, no value in any answer or audit, write rate limit.
- `runner/test/vault.test.mjs`: the relay (per-session tokens, GET only, bearer
  added by the relay), the real `scripts/casa-vault` end to end (exact value on
  stdout, reasons on stderr, nothing on disk, exit codes), `add`/`set` with the
  secret from stdin, a file or an env var arriving byte-exact in casa's body and
  never on argv or stdout, `--password <x>` refused, the session env and PATH,
  `vault_search` and `vault_add` for managers only.
- The decryption was also checked offline against CT105's real cached vault
  (all 90 items and their passwords decrypt).
