# Homelab manager

**What it is.** A casa project, "Homelab", on the ct105 runner
(`/home/agent/homelab`, its own git repo). Its top manager is the single agent
that changes infrastructure: servers and containers on the Proxmox host,
compose stacks, systemd units and timers, Cloudflare DNS and the tunnel on
CT102, AdGuard rewrites, hosting new services, backups. Devon approved it on
2026-12-07 so infra work stops going through the Casa manager.

**What it is not.** casa itself (CT117 `/opt/casa`, its deploy, the runners)
stays with the Casa manager. App code stays with each project's manager;
Homelab runs their containers and timers.

## How other managers reach it

```
message_project({project: "Homelab", text: "<what, where, why, how to verify>"})
```

Include the host/CT, the desired end state, and how you'll check it. It answers
with `message_project({project: "<yours>"})`. Credential steps (logins, OAuth,
new API keys) are Devon's and it will hand them back.

## What it works from

- Brief: `/home/agent/homelab/CLAUDE.md` (role, push-back list, service map,
  config locations). Box facts stay in `/home/agent/CLAUDE.md`.
- Vault: `/home/agent/homelab/bin/vault names|get`. It unlocks with
  `/home/agent/.vw_credentials` under the shared lock
  `/home/agent/casa-work-jobs/.bw.lock` and locks again afterwards. No
  step from Devon was needed.
- Ops log, append-only: `/home/agent/homelab/log/YYYY-MM.md`. Every change is
  logged there with what changed, where, the backup path, the rollback and who
  asked.
- Rules: back up before editing (`f.bak-YYYYMMDD`), verify after every change,
  fail visibly, never print or commit secrets. It must never restart CT105,
  VM101, the host or `claude-agent.service`, never run `mount -a`, and never
  copy files into `/opt/casa`.

## How it was set up (2026-12-07)

- Project registered with `POST /api/v1/claude/runners/ct105/projects`
  `{"name":"Homelab","path":"/home/agent/homelab"}` (as agent `casa-worker`).
- The manager session `0c1d9dd1-b0e0-42e8-9dd5-b5ec8a954c81` was started by the
  Casa manager's worker c9450219, at Devon's request, with
  `POST /api/v1/claude/sessions {"runner":"ct105","project":"Homelab","manager":true,…}`
  and **without** `from: "agent"`. As a result the audit log attributes it to
  Devon. This was deliberate: a session started with `from: "agent"` becomes
  an agent's job (`spawned_by`), which is hidden from Devon's Projects list and
  never pushes to his phone. Devon talks to this manager directly, so it needs
  to be visible.
