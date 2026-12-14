# casa-vault: read-only vault access for agents

Devon's decision (2026-12-14): every casa team on every runner (ct105, homepc,
workpc) may READ the whole vault, through Casa. **No vault master password or
API key is ever placed on a PC.** casa on CT117 holds the only login and does
the decryption; runners and sessions only ever see the one value they asked for.

## Who can use it, and how

| Who | How | Sees |
|---|---|---|
| Managers (no shell) | `mcp__casa__vault_search {query}` | ids, names, types, usernames, folders. **Never a value** (a tool result lands in the transcript). |
| Workers, deploy workers | `casa-vault` in their shell (on PATH in every team session on every runner) | one value at a time, on stdout |

```
casa-vault search <words...>                 # id<TAB>name<TAB>type<TAB>username<TAB>folder, one per line
casa-vault get <name-or-id>                  # the item WITHOUT values: which fields it has
casa-vault get <name-or-id> --field <f>      # exactly that one value, nothing else
casa-vault status                            # configured / unlocked on casa, last error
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

## How it works

```
worker shell ── casa-vault (bash + curl) ──► 127.0.0.1 relay in the runner        (per-session token)
                                              │ adds the runner's bearer + sid
                                              ▼
                       casa  POST /api/v1/vault/agent/{search,item,status}        (CT117)
                                              │ the only vault login, in memory while unlocked
                                              ▼
                       Vaultwarden  prelogin · connect/token · GET /api/sync       (CT107, read only)
```

- **Auth** is the Library agent tools' model (`src/library-agent.ts`): the
  runner's own link bearer (`casarun1.<runner>.<secret>`) plus `sid`, which
  must be a casa TEAM session (manager, worker, deploy) of THAT runner. A
  wrong bearer is 404; a phone chat or another runner's session is 403 and an
  audited denial.
- **The relay** (`runner/src/vault.mjs`) listens on 127.0.0.1 on a random port.
  Every team session's environment gets `CASA_VAULT_URL`, `CASA_VAULT_TOKEN`
  (24 random bytes, one per session, revoked when the session ends, new after a
  runner restart) and the runner's own `bin/` directory (beside its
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
  for search; a secret field is decrypted only when asked for. The only requests
  it can make are prelogin, token and `GET /api/sync`: nothing writes.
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
- Even with this account, casa itself offers no write route; Vaultwarden's
  "Can view" makes the account read-only server-side as well.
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
- `runner/test/vault.test.mjs`: the relay (per-session tokens, GET only, bearer
  added by the relay), the real `scripts/casa-vault` end to end (exact value on
  stdout, reasons on stderr, nothing on disk, exit codes), the session env and
  PATH, `vault_search` for managers only.
- The decryption was also checked offline against CT105's real cached vault
  (all 90 items and their passwords decrypt).
