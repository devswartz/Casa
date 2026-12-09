#!/usr/bin/env python3
"""Prometheus exporter for the Notivelo app (prod + staging) on CT115.

2026-12-09: prod reads Postgres (collector label "postgres", connection from the
libpq PG* environment, or NOTIVELO_PG_DSN as override, see docs/ops/notivelo-exporter-pg.md); staging stays on SQLite.

Three sources, each independent so one failing never blanks the others
(the lesson from media_queue_size.py: a single bad call must not take the
whole scrape down):

  1. SQLite, opened strictly read-only via a file: URI with mode=ro so the
     sqlite3 driver can never create the db file. A plain path would create
     an empty root-owned noteapp.db if the app had not booted yet, which is
     exactly the bug that crash-looped both envs with SQLITE_READONLY.
  2. The app's own /api/admin/stats, for things only the live process knows:
     open collab/event sockets and request counters. Needs an admin login;
     skipped cleanly when no credentials are configured.
  3. The filesystem: data dir sizes and the backup archives.

Serves the Prometheus text format on :9101. Scrape values are refreshed on
demand with a short cache so several scrapers cannot stampede SQLite.
"""

import json
import os
import re
import sqlite3

try:  # only needed on the Postgres path
    import psycopg
    DB_ERRORS = (sqlite3.Error, psycopg.Error)
except ImportError:  # pragma: no cover
    psycopg = None
    DB_ERRORS = (sqlite3.Error,)
import ssl
import threading
from concurrent.futures import ThreadPoolExecutor
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = int(os.environ.get("EXPORTER_PORT", "9101"))
CACHE_TTL = float(os.environ.get("CACHE_TTL", "15"))

ENVS = {
    "prod": {
        "data": "/opt/noteapp/prod/data",
        "url": "http://127.0.0.1:3100",
        "backups": "/mnt/noteapp-backups/prod",
        "container": "noteapp-prod",
        # Since the 2026-12-09 cutover prod runs on Postgres. noteapp.db in the
        # data dir is a frozen rollback copy and must NOT be read for metrics.
        "db": "postgres",
    },
    "staging": {
        "data": "/opt/noteapp/staging/data",
        "url": "http://127.0.0.1:3101",
        "backups": "/mnt/noteapp-backups/staging",
        "container": "noteapp-staging",
    },
}

# Admin credentials, if supplied. Without them the admin_* metrics are simply absent.
ADMIN_EMAIL = os.environ.get("NOTIVELO_ADMIN_EMAIL", "").strip()
ADMIN_PASSWORD = os.environ.get("NOTIVELO_ADMIN_PASSWORD", "")

# The exporter's own login is a service account, not a person. It is excluded
# from user counts, the per-user table and the signup history, so the dashboard
# keeps reporting real humans. Counted separately for transparency.
SERVICE_ACCOUNTS = {e.strip().lower() for e in
                    os.environ.get("NOTIVELO_SERVICE_ACCOUNTS", ADMIN_EMAIL).split(",")
                    if e.strip()}


def _sql_not_service(col="email"):
    """SQL predicate excluding service accounts, safe to inline (no user input)."""
    if not SERVICE_ACCOUNTS:
        return "1=1"
    vals = ",".join("'" + e.replace("'", "''") + "'" for e in SERVICE_ACCOUNTS)
    return f"LOWER({col}) NOT IN ({vals})"


def esc(v: str) -> str:
    return str(v).replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")


class Metrics:
    """Accumulates samples and renders the Prometheus text exposition format."""

    def __init__(self):
        self.families = {}
        self.order = []

    def add(self, name, value, labels=None, help_text=None, mtype="gauge"):
        if value is None:
            return
        if name not in self.families:
            self.families[name] = {"help": help_text or name, "type": mtype, "samples": []}
            self.order.append(name)
        lbl = ""
        if labels:
            lbl = "{" + ",".join(f'{k}="{esc(v)}"' for k, v in labels.items() if v is not None) + "}"
        self.families[name]["samples"].append(f"{name}{lbl} {value}")

    def merge(self, other: "Metrics") -> None:
        """Fold another Metrics into this one, keeping family order and help text."""
        for name in other.order:
            f = other.families[name]
            if name not in self.families:
                self.families[name] = {"help": f["help"], "type": f["type"], "samples": []}
                self.order.append(name)
            self.families[name]["samples"].extend(f["samples"])

    def render(self) -> str:
        out = []
        for name in self.order:
            f = self.families[name]
            out.append(f"# HELP {name} {f['help']}")
            out.append(f"# TYPE {name} {f['type']}")
            out.extend(f["samples"])
        return "\n".join(out) + "\n"


# ---------------------------------------------------------------- sqlite

def q1(db, sql, default=0):
    try:
        row = db.execute(sql).fetchone()
        return default if row is None or row[0] is None else row[0]
    except DB_ERRORS:
        return default


def qall(db, sql):
    try:
        return db.execute(sql).fetchall()
    except DB_ERRORS:
        return []


def table_exists(db, name):
    return q1(db, f"SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='{name}'") > 0


def collect_sqlite(m: Metrics, env: str, cfg: dict):
    path = Path(cfg["data"]) / "noteapp.db"
    if not path.exists():
        m.add("notivelo_db_present", 0, {"env": env}, "1 if the app database file exists")
        return
    m.add("notivelo_db_present", 1, {"env": env}, "1 if the app database file exists")

    # mode=ro: never let the driver create or write this file. See module docstring.
    db = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=5)
    try:
        db.execute("PRAGMA query_only = 1")
        L = {"env": env}
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime())

        ns = _sql_not_service()
        m.add("notivelo_users_total",
              q1(db, f"SELECT COUNT(*) FROM users WHERE id <> 'deleted-user' AND {ns}"),
              L, "Registered users, excluding service accounts")
        m.add("notivelo_users_verified_total",
              q1(db, "SELECT COUNT(*) FROM users WHERE email_verified_at IS NOT NULL "
                     f"AND id <> 'deleted-user' AND {ns}"),
              L, "Users with a verified email address, excluding service accounts")
        m.add("notivelo_service_accounts_total",
              q1(db, f"SELECT COUNT(*) FROM users WHERE id <> 'deleted-user' AND NOT ({ns})"),
              L, "Accounts excluded from the user metrics as service accounts")

        live = ("SELECT COUNT(*) FROM refresh_tokens r WHERE r.revoked_at IS NULL "
                f"AND r.used_at IS NULL AND r.expires_at > '{now_iso}' "
                "AND EXISTS (SELECT 1 FROM users u WHERE u.id = r.user_id AND "
                f"{_sql_not_service('u.email')})")
        m.add("notivelo_sessions_active", q1(db, live), L, "Live refresh tokens (signed-in devices)")

        # Content, excluding anything already in the trash.
        for metric, table, help_text in [
            ("notivelo_pages_total", "pages", "Pages not in the trash"),
            ("notivelo_notebooks_total", "notebooks", "Notebooks not in the trash"),
        ]:
            m.add(metric, q1(db, f"SELECT COUNT(*) FROM {table} WHERE deleted_at IS NULL"), L, help_text)
        m.add("notivelo_pages_trashed", q1(db, "SELECT COUNT(*) FROM pages WHERE deleted_at IS NOT NULL"),
              L, "Pages currently in the trash")
        m.add("notivelo_sections_total", q1(db, "SELECT COUNT(*) FROM sections"), L, "Sections")
        m.add("notivelo_page_versions_total", q1(db, "SELECT COUNT(*) FROM page_versions"), L,
              "Stored page version snapshots")

        for status in ("open", "done"):
            m.add("notivelo_tasks", q1(db, f"SELECT COUNT(*) FROM tasks WHERE status='{status}'"),
                  {"env": env, "status": status}, "Tasks by status")
        m.add("notivelo_tasks_overdue", q1(
            db, "SELECT COUNT(*) FROM tasks WHERE status='open' AND due_date IS NOT NULL "
                f"AND due_date < '{time.strftime('%Y-%m-%d')}'"), L, "Open tasks past their due date")

        for extra, table in [("comments", "comments"), ("tags", "tags"), ("workspaces", "workspaces"),
                             ("teams", "teams"), ("templates", "templates")]:
            if table_exists(db, table):
                m.add(f"notivelo_{extra}_total", q1(db, f"SELECT COUNT(*) FROM {table}"), L, f"Total {extra}")

        # Pages split by kind (document vs canvas), to watch the v0.3.0 conversion.
        for kind, n in qall(db, "SELECT kind, COUNT(*) FROM pages WHERE deleted_at IS NULL GROUP BY kind"):
            m.add("notivelo_pages_by_kind", n, {"env": env, "kind": kind or "unknown"}, "Pages by kind")

        # Attachments: count and bytes, broken down by broad mime type.
        m.add("notivelo_files_total", q1(db, "SELECT COUNT(*) FROM files"), L, "Attachment records")
        m.add("notivelo_files_bytes", q1(db, "SELECT COALESCE(SUM(size),0) FROM files"), L,
              "Total attachment bytes recorded in the database")
        for mime, n, b in qall(db, "SELECT substr(mime,1,instr(mime||'/','/')-1) AS top, COUNT(*), "
                                   "COALESCE(SUM(size),0) FROM files GROUP BY top"):
            m.add("notivelo_files_by_type_total", n, {"env": env, "type": mime or "other"},
                  "Attachments by top-level mime type")
            m.add("notivelo_files_by_type_bytes", b, {"env": env, "type": mime or "other"},
                  "Attachment bytes by top-level mime type")

        # Devices registered for push.
        for platform, n in qall(db, "SELECT platform, COUNT(*) FROM device_tokens GROUP BY platform"):
            m.add("notivelo_device_tokens", n, {"env": env, "platform": platform}, "Push device tokens")

        # Activity rates. The activity table stores ISO-8601 strings, so string
        # comparison against an ISO cutoff is a correct chronological comparison.
        for window, hours in (("1h", 1), ("24h", 24), ("7d", 168), ("30d", 720)):
            cutoff = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.time() - hours * 3600))
            m.add("notivelo_activity_events", q1(db, f"SELECT COUNT(*) FROM activity WHERE created_at > '{cutoff}'"),
                  {"env": env, "window": window}, "Activity events in a trailing window")
            m.add("notivelo_active_users", q1(
                db, f"SELECT COUNT(DISTINCT actor_id) FROM activity WHERE created_at > '{cutoff}'"),
                {"env": env, "window": window}, "Distinct users acting in a trailing window")

        # Per-verb activity in the last 24h, so the dashboard can show what kind of work is happening.
        cutoff24 = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.time() - 86400))
        for verb, n in qall(db, f"SELECT verb, COUNT(*) FROM activity WHERE created_at > '{cutoff24}' GROUP BY verb"):
            m.add("notivelo_activity_by_verb_24h", n, {"env": env, "verb": verb}, "Activity events by verb, last 24h")

        # Per-user last seen: the newest refresh-token row per user. Every sign-in
        # and every /auth/refresh inserts a row, so this tracks the app being open
        # (~every 15 min), not just edits. Deliberately NOT q1/qall: those swallow
        # errors, and a failed read here must surface as collector_up=0 rather than
        # a silently missing series. Users with no rows (expired tokens are purged
        # after 30 days) simply get no sample -- never a 0.
        last_seen, last_seen_err = {}, None
        try:
            for uid, raw, epoch in db.execute(
                    "SELECT user_id, MAX(created_at), "
                    "CAST(strftime('%s', MAX(created_at)) AS INTEGER) AS last_seen "
                    "FROM refresh_tokens GROUP BY user_id").fetchall():
                if raw is not None and epoch is None:
                    raise ValueError(f"unparseable refresh_tokens.created_at {str(raw)[:40]!r}")
                if epoch is not None:
                    last_seen[uid] = epoch
        except Exception as e:
            last_seen, last_seen_err = {}, e

        # Per-user aggregates. Counts and timestamps only, never titles or content.
        users = qall(db, "SELECT id, name, email, created_at FROM users "
                             f"WHERE id <> 'deleted-user' AND {ns}")
        for uid, name, email, created in users:
            U = {"env": env, "user": name or email or uid, "email": email or ""}
            m.add("notivelo_user_pages", q1(db, f"SELECT COUNT(*) FROM pages WHERE created_by='{uid}' AND deleted_at IS NULL"),
                  U, "Pages created by a user")
            m.add("notivelo_user_tasks_open", q1(db, f"SELECT COUNT(*) FROM tasks WHERE created_by='{uid}' AND status='open'"),
                  U, "Open tasks created by a user")
            m.add("notivelo_user_activity_7d", q1(db, f"SELECT COUNT(*) FROM activity WHERE actor_id='{uid}' AND created_at > '"
                  + time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(time.time() - 604800)) + "'"),
                  U, "Activity events by a user in the last 7 days")
            last = q1(db, f"SELECT MAX(created_at) FROM activity WHERE actor_id='{uid}'", default=None)
            if last:
                m.add("notivelo_user_last_active_seconds", iso_to_epoch(last), U,
                      "Unix time of a user's most recent activity event")
            if created:
                m.add("notivelo_user_created_seconds", iso_to_epoch(created), U, "Unix time a user registered")
            if uid in last_seen:
                m.add("notivelo_user_last_seen_seconds", last_seen[uid], U,
                      "Unix time of a user's most recent session refresh or sign-in")

        # Signup and content-creation history, bucketed by day, for growth charts.
        for day, n in qall(db, "SELECT substr(created_at,1,10), COUNT(*) FROM users "
                               f"WHERE id <> 'deleted-user' AND {ns} GROUP BY 1"):
            m.add("notivelo_signups_by_day", n, {"env": env, "day": day}, "User signups per calendar day (UTC)")

        newest = q1(db, "SELECT MAX(updated_at) FROM pages", default=None)
        if newest:
            m.add("notivelo_last_page_edit_seconds", iso_to_epoch(newest), L,
                  "Unix time of the most recent page edit")

        # Document size. A huge ydoc relative to its text means heavy CRDT
        # overhead, which the *client* pays on every open and keystroke -- the
        # server only stores the blob. This is the metric that would have made
        # a 4.4MB page obvious before anyone hit lag on it.
        big = qall(db, "SELECT id, length(ydoc), length(text) FROM pages "
                       "WHERE ydoc IS NOT NULL ORDER BY length(ydoc) DESC LIMIT 1")
        if big:
            pid, ydoc_len, text_len = big[0]
            m.add("notivelo_page_ydoc_bytes_max", ydoc_len, {"env": env, "page_id": pid},
                  "Size of the largest page document; page id only, never its title")
            m.add("notivelo_page_text_bytes_at_max", text_len or 0, {"env": env, "page_id": pid},
                  "Plain-text size of that same largest page, for the CRDT-overhead ratio")
        m.add("notivelo_page_ydoc_bytes_sum", q1(db, "SELECT COALESCE(SUM(length(ydoc)),0) FROM pages"),
              L, "Total bytes of all page documents")
        for label, floor in (("256kb", 262144), ("1mb", 1048576), ("4mb", 4194304)):
            m.add("notivelo_pages_large", q1(db, f"SELECT COUNT(*) FROM pages WHERE length(ydoc) > {floor}"),
                  {"env": env, "over": label}, "Pages whose document exceeds a size threshold")

        # SQLite internals worth watching as the database grows.
        page_size = q1(db, "PRAGMA page_size")
        m.add("notivelo_db_page_count", q1(db, "PRAGMA page_count"), L, "SQLite pages in the database")
        m.add("notivelo_db_freelist_pages", q1(db, "PRAGMA freelist_count"), L,
              "Free (reusable) SQLite pages; high values mean a VACUUM would reclaim space")
        m.add("notivelo_db_page_size_bytes", page_size, L, "SQLite page size")
    finally:
        db.close()
    # Raised only after every other sqlite metric was emitted, so a last_seen
    # failure flags the collector without blanking the rest of it.
    if last_seen_err is not None:
        raise RuntimeError(f"last_seen: {last_seen_err}")


def table_exists_pg(db, name):
    return q1(db, "SELECT COUNT(*) FROM information_schema.tables "
                  f"WHERE table_schema = 'notivelo' AND table_name = '{name}'") > 0


def collect_postgres(m: Metrics, env: str, cfg: dict):
    # Read-only by construction: the role only has SELECT, and the session is
    # also forced read-only. verify-full TLS comes from the DSN (see the doc).
    # Connection: NOTIVELO_PG_DSN if set (optional override), otherwise an
    # empty conninfo so libpq reads PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD/
    # PGSSLMODE/PGSSLROOTCERT from the environment (/etc/notivelo-exporter/pg.env).
    dsn = os.environ.get("NOTIVELO_PG_DSN", "").strip()
    if not dsn and not os.environ.get("PGHOST"):
        raise RuntimeError("neither NOTIVELO_PG_DSN nor PGHOST is set")
    m.add("notivelo_db_present", 1, {"env": env}, "1 if the app database is reachable")
    m.add("notivelo_db_backend_info", 1, {"env": env, "backend": "postgres"}, "Which database the app runs on")
    db = psycopg.connect(dsn, autocommit=True, connect_timeout=5,
                         options="-c search_path=notivelo -c default_transaction_read_only=on "
                                 "-c statement_timeout=10000")
    try:
        L = {"env": env}
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime())

        ns = _sql_not_service()
        m.add("notivelo_users_total",
              q1(db, f"SELECT COUNT(*) FROM users WHERE id <> 'deleted-user' AND {ns}"),
              L, "Registered users, excluding service accounts")
        m.add("notivelo_users_verified_total",
              q1(db, "SELECT COUNT(*) FROM users WHERE email_verified_at IS NOT NULL "
                     f"AND id <> 'deleted-user' AND {ns}"),
              L, "Users with a verified email address, excluding service accounts")
        m.add("notivelo_service_accounts_total",
              q1(db, f"SELECT COUNT(*) FROM users WHERE id <> 'deleted-user' AND NOT ({ns})"),
              L, "Accounts excluded from the user metrics as service accounts")

        live = ("SELECT COUNT(*) FROM refresh_tokens r WHERE r.revoked_at IS NULL "
                f"AND r.used_at IS NULL AND r.expires_at > '{now_iso}' "
                "AND EXISTS (SELECT 1 FROM users u WHERE u.id = r.user_id AND "
                f"{_sql_not_service('u.email')})")
        m.add("notivelo_sessions_active", q1(db, live), L, "Live refresh tokens (signed-in devices)")

        # Content, excluding anything already in the trash.
        for metric, table, help_text in [
            ("notivelo_pages_total", "pages", "Pages not in the trash"),
            ("notivelo_notebooks_total", "notebooks", "Notebooks not in the trash"),
        ]:
            m.add(metric, q1(db, f"SELECT COUNT(*) FROM {table} WHERE deleted_at IS NULL"), L, help_text)
        m.add("notivelo_pages_trashed", q1(db, "SELECT COUNT(*) FROM pages WHERE deleted_at IS NOT NULL"),
              L, "Pages currently in the trash")
        m.add("notivelo_sections_total", q1(db, "SELECT COUNT(*) FROM sections"), L, "Sections")
        m.add("notivelo_page_versions_total", q1(db, "SELECT COUNT(*) FROM page_versions"), L,
              "Stored page version snapshots")

        for status in ("open", "done"):
            m.add("notivelo_tasks", q1(db, f"SELECT COUNT(*) FROM tasks WHERE status='{status}'"),
                  {"env": env, "status": status}, "Tasks by status")
        m.add("notivelo_tasks_overdue", q1(
            db, "SELECT COUNT(*) FROM tasks WHERE status='open' AND due_date IS NOT NULL "
                f"AND due_date < '{time.strftime('%Y-%m-%d')}'"), L, "Open tasks past their due date")

        for extra, table in [("comments", "comments"), ("tags", "tags"), ("workspaces", "workspaces"),
                             ("teams", "teams"), ("templates", "templates")]:
            if table_exists_pg(db, table):
                m.add(f"notivelo_{extra}_total", q1(db, f"SELECT COUNT(*) FROM {table}"), L, f"Total {extra}")

        # Pages split by kind (document vs canvas), to watch the v0.3.0 conversion.
        for kind, n in qall(db, "SELECT kind, COUNT(*) FROM pages WHERE deleted_at IS NULL GROUP BY kind"):
            m.add("notivelo_pages_by_kind", n, {"env": env, "kind": kind or "unknown"}, "Pages by kind")

        # Attachments: count and bytes, broken down by broad mime type.
        m.add("notivelo_files_total", q1(db, "SELECT COUNT(*) FROM files"), L, "Attachment records")
        m.add("notivelo_files_bytes", q1(db, "SELECT COALESCE(SUM(size),0) FROM files"), L,
              "Total attachment bytes recorded in the database")
        for mime, n, b in qall(db, "SELECT split_part(mime,'/',1) AS top, COUNT(*), "
                                   "COALESCE(SUM(size),0) FROM files GROUP BY top"):
            m.add("notivelo_files_by_type_total", n, {"env": env, "type": mime or "other"},
                  "Attachments by top-level mime type")
            m.add("notivelo_files_by_type_bytes", b, {"env": env, "type": mime or "other"},
                  "Attachment bytes by top-level mime type")

        # Devices registered for push.
        for platform, n in qall(db, "SELECT platform, COUNT(*) FROM device_tokens GROUP BY platform"):
            m.add("notivelo_device_tokens", n, {"env": env, "platform": platform}, "Push device tokens")

        # Activity rates. The activity table stores ISO-8601 strings, so string
        # comparison against an ISO cutoff is a correct chronological comparison.
        for window, hours in (("1h", 1), ("24h", 24), ("7d", 168), ("30d", 720)):
            cutoff = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.time() - hours * 3600))
            m.add("notivelo_activity_events", q1(db, f"SELECT COUNT(*) FROM activity WHERE created_at > '{cutoff}'"),
                  {"env": env, "window": window}, "Activity events in a trailing window")
            m.add("notivelo_active_users", q1(
                db, f"SELECT COUNT(DISTINCT actor_id) FROM activity WHERE created_at > '{cutoff}'"),
                {"env": env, "window": window}, "Distinct users acting in a trailing window")

        # Per-verb activity in the last 24h, so the dashboard can show what kind of work is happening.
        cutoff24 = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.time() - 86400))
        for verb, n in qall(db, f"SELECT verb, COUNT(*) FROM activity WHERE created_at > '{cutoff24}' GROUP BY verb"):
            m.add("notivelo_activity_by_verb_24h", n, {"env": env, "verb": verb}, "Activity events by verb, last 24h")

        # Per-user last seen: the newest refresh-token row per user. Every sign-in
        # and every /auth/refresh inserts a row, so this tracks the app being open
        # (~every 15 min), not just edits. Deliberately NOT q1/qall: those swallow
        # errors, and a failed read here must surface as collector_up=0 rather than
        # a silently missing series. Users with no rows (expired tokens are purged
        # after 30 days) simply get no sample -- never a 0.
        last_seen, last_seen_err = {}, None
        try:
            for uid, raw, epoch in db.execute(
                    "SELECT user_id, MAX(created_at), "
                    "CAST(EXTRACT(EPOCH FROM MAX(created_at)::timestamptz) AS BIGINT) AS last_seen "
                    "FROM refresh_tokens GROUP BY user_id").fetchall():
                if raw is not None and epoch is None:
                    raise ValueError(f"unparseable refresh_tokens.created_at {str(raw)[:40]!r}")
                if epoch is not None:
                    last_seen[uid] = epoch
        except Exception as e:
            last_seen, last_seen_err = {}, e

        # Per-user aggregates. Counts and timestamps only, never titles or content.
        users = qall(db, "SELECT id, name, email, created_at FROM users "
                             f"WHERE id <> 'deleted-user' AND {ns}")
        for uid, name, email, created in users:
            U = {"env": env, "user": name or email or uid, "email": email or ""}
            m.add("notivelo_user_pages", q1(db, f"SELECT COUNT(*) FROM pages WHERE created_by='{uid}' AND deleted_at IS NULL"),
                  U, "Pages created by a user")
            m.add("notivelo_user_tasks_open", q1(db, f"SELECT COUNT(*) FROM tasks WHERE created_by='{uid}' AND status='open'"),
                  U, "Open tasks created by a user")
            m.add("notivelo_user_activity_7d", q1(db, f"SELECT COUNT(*) FROM activity WHERE actor_id='{uid}' AND created_at > '"
                  + time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(time.time() - 604800)) + "'"),
                  U, "Activity events by a user in the last 7 days")
            last = q1(db, f"SELECT MAX(created_at) FROM activity WHERE actor_id='{uid}'", default=None)
            if last:
                m.add("notivelo_user_last_active_seconds", iso_to_epoch(last), U,
                      "Unix time of a user's most recent activity event")
            if created:
                m.add("notivelo_user_created_seconds", iso_to_epoch(created), U, "Unix time a user registered")
            if uid in last_seen:
                m.add("notivelo_user_last_seen_seconds", last_seen[uid], U,
                      "Unix time of a user's most recent session refresh or sign-in")

        # Signup and content-creation history, bucketed by day, for growth charts.
        for day, n in qall(db, "SELECT substr(created_at,1,10), COUNT(*) FROM users "
                               f"WHERE id <> 'deleted-user' AND {ns} GROUP BY 1"):
            m.add("notivelo_signups_by_day", n, {"env": env, "day": day}, "User signups per calendar day (UTC)")

        newest = q1(db, "SELECT MAX(updated_at) FROM pages", default=None)
        if newest:
            m.add("notivelo_last_page_edit_seconds", iso_to_epoch(newest), L,
                  "Unix time of the most recent page edit")

        # Document size. A huge ydoc relative to its text means heavy CRDT
        # overhead, which the *client* pays on every open and keystroke -- the
        # server only stores the blob. This is the metric that would have made
        # a 4.4MB page obvious before anyone hit lag on it.
        big = qall(db, "SELECT id, octet_length(ydoc), length(text) FROM pages "
                       "WHERE ydoc IS NOT NULL ORDER BY octet_length(ydoc) DESC LIMIT 1")
        if big:
            pid, ydoc_len, text_len = big[0]
            m.add("notivelo_page_ydoc_bytes_max", ydoc_len, {"env": env, "page_id": pid},
                  "Size of the largest page document; page id only, never its title")
            m.add("notivelo_page_text_bytes_at_max", text_len or 0, {"env": env, "page_id": pid},
                  "Plain-text size of that same largest page, for the CRDT-overhead ratio")
        m.add("notivelo_page_ydoc_bytes_sum", q1(db, "SELECT COALESCE(SUM(octet_length(ydoc)),0) FROM pages"),
              L, "Total bytes of all page documents")
        for label, floor in (("256kb", 262144), ("1mb", 1048576), ("4mb", 4194304)):
            m.add("notivelo_pages_large", q1(db, f"SELECT COUNT(*) FROM pages WHERE octet_length(ydoc) > {floor}"),
                  {"env": env, "over": label}, "Pages whose document exceeds a size threshold")

        # Postgres: database size (works for any role) instead of SQLite page counters.
        m.add("notivelo_db_size_bytes", q1(db, "SELECT pg_database_size(current_database())"), L,
              "Size of the Postgres database in bytes")
    finally:
        db.close()
    # Raised only after every other sqlite metric was emitted, so a last_seen
    # failure flags the collector without blanking the rest of it.
    if last_seen_err is not None:
        raise RuntimeError(f"last_seen: {last_seen_err}")


def iso_to_epoch(s):
    """Parse the app's ISO-8601 timestamps into unix seconds, tolerating ms and Z."""
    if not s:
        return None
    s = str(s).strip().replace("Z", "+00:00")
    s = re.sub(r"\.\d+", "", s)
    for fmt in ("%Y-%m-%dT%H:%M:%S%z", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S"):
        try:
            t = time.strptime(s, fmt) if "%z" not in fmt else None
            if t is not None:
                return int(time.mktime(t) - time.timezone)
            import datetime
            return int(datetime.datetime.strptime(s, fmt).timestamp())
        except ValueError:
            continue
    return None


# ------------------------------------------------------------ filesystem

def dir_bytes(path: Path) -> int:
    total = 0
    try:
        for p in path.rglob("*"):
            try:
                if p.is_file():
                    total += p.stat().st_size
            except OSError:
                pass
    except OSError:
        pass
    return total


def collect_files(m: Metrics, env: str, cfg: dict):
    data = Path(cfg["data"])
    L = {"env": env}
    # On Postgres the SQLite files are a frozen rollback copy: publishing their
    # size would present a dead file as the live database.
    for name in (() if cfg.get("db") == "postgres" else ("noteapp.db", "noteapp.db-wal", "noteapp.db-shm")):
        f = data / name
        try:
            m.add("notivelo_db_file_bytes", f.stat().st_size, {"env": env, "file": name},
                  "Size of each database file on disk")
        except OSError:
            pass
    m.add("notivelo_uploads_bytes", dir_bytes(data / "files"), L, "Bytes stored in the uploads directory")
    try:
        m.add("notivelo_uploads_files", sum(1 for p in (data / "files").iterdir() if p.is_file()), L,
              "Number of files in the uploads directory")
    except OSError:
        pass

    # Backups: freshness matters more than count, so expose the newest archive's age and size.
    bdir = Path(cfg["backups"])
    archives = []
    for sub in ("daily", "weekly"):
        d = bdir / sub
        if d.is_dir():
            files = [p for p in d.iterdir() if p.is_file() and p.suffix in (".gz", ".tar", ".zst", ".tgz")]
            m.add("notivelo_backup_count", len(files), {"env": env, "tier": sub}, "Backup archives retained")
            m.add("notivelo_backup_bytes", sum(p.stat().st_size for p in files),
                  {"env": env, "tier": sub}, "Total bytes of retained backups")
            archives += files
    if archives:
        newest = max(archives, key=lambda p: p.stat().st_mtime)
        st = newest.stat()
        m.add("notivelo_backup_last_seconds", int(st.st_mtime), L, "Unix time of the most recent backup archive")
        m.add("notivelo_backup_last_bytes", st.st_size, L, "Size of the most recent backup archive")


# --------------------------------------------------------------- health

def collect_health(m: Metrics, env: str, cfg: dict):
    """Unauthenticated /api/health: liveness plus the running build.

    Exposing the version as an info-metric label is what lets Grafana draw a
    deploy timeline -- each time the label value changes, a new release went
    out, which is far easier to read than hunting through container logs.
    """
    req = urllib.request.Request(f"{cfg['url']}/api/health")
    start = time.time()
    with urllib.request.urlopen(req, timeout=8) as r:
        body = json.load(r)
    m.add("notivelo_health_ok", 1 if body.get("ok") else 0, {"env": env},
          "1 if the app reports itself healthy on its own origin port")
    m.add("notivelo_health_latency_seconds", round(time.time() - start, 4), {"env": env},
          "Round-trip time of a direct origin health check")
    version = body.get("version")
    if version:
        m.add("notivelo_build_info", 1, {"env": env, "version": version},
              "Running build of the app, as its own health endpoint reports it")


# ----------------------------------------------------------- admin stats

_token_cache = {}


def admin_token(env: str, base: str):
    """Log in as the instance admin, reusing the access token until it is rejected."""
    cached = _token_cache.get(env)
    if cached and cached["expires"] > time.time():
        return cached["token"]
    body = json.dumps({"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD}).encode()
    req = urllib.request.Request(f"{base}/api/auth/login", data=body,
                                 headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=8) as r:
        data = json.load(r)
    token = data.get("accessToken")
    if not token:
        raise RuntimeError("login returned no accessToken")

    # Hand the refresh token straight back so this login never shows up as a
    # live session. Best-effort: if it fails the token simply expires on its own.
    refresh = data.get("refreshToken")
    if refresh:
        try:
            out = json.dumps({"refreshToken": refresh}).encode()
            lo = urllib.request.Request(f"{base}/api/auth/logout", data=out,
                                        headers={"Content-Type": "application/json",
                                                 "Authorization": f"Bearer {token}"},
                                        method="POST")
            urllib.request.urlopen(lo, timeout=8).read()
        except Exception:
            pass

    # Hold the access token for its real advertised lifetime, less a safety
    # margin, instead of a guessed interval -- fewer logins, fewer stale rows.
    ttl = data.get("expiresIn") or 900
    _token_cache[env] = {"token": token, "expires": time.time() + max(ttl - 90, 60)}
    return token


def collect_admin(m: Metrics, env: str, cfg: dict):
    configured = bool(ADMIN_EMAIL and ADMIN_PASSWORD)
    m.add("notivelo_admin_configured", int(configured), {"env": env},
          "1 if admin credentials are present, so the socket/request metrics can be collected")
    if not configured:
        return
    base = cfg["url"]
    token = admin_token(env, base)
    req = urllib.request.Request(f"{base}/api/admin/stats", headers={"Authorization": f"Bearer {token}"})
    try:
        with urllib.request.urlopen(req, timeout=8) as r:
            s = json.load(r)
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            _token_cache.pop(env, None)  # force a fresh login on the next scrape
        raise

    L = {"env": env}
    m.add("notivelo_process_uptime_seconds", s.get("uptimeS"), L, "Seconds the app process has been running")
    mem = s.get("memoryMb") or {}
    m.add("notivelo_process_memory_bytes", (mem.get("rss") or 0) * 1_000_000, {"env": env, "kind": "rss"},
          "App process memory reported by the app itself")
    m.add("notivelo_process_memory_bytes", (mem.get("heapUsed") or 0) * 1_000_000, {"env": env, "kind": "heap_used"},
          "App process memory reported by the app itself")

    sockets = s.get("sockets") or {}
    for kind, stats in sockets.items():
        if isinstance(stats, dict):
            for key, val in stats.items():
                if isinstance(val, (int, float)):
                    m.add("notivelo_sockets", val, {"env": env, "channel": kind, "stat": key},
                          "Live WebSocket counters from the app")
        elif isinstance(stats, (int, float)):
            m.add("notivelo_sockets", stats, {"env": env, "channel": kind, "stat": "count"},
                  "Live WebSocket counters from the app")

    reqs = s.get("requests") or {}
    flatten_requests(m, env, reqs)


def flatten_requests(m: Metrics, env: str, reqs):
    """Split requestStats() into counters and gauges.

    `total` and the byStatus buckets are cumulative since process start, so they
    are real counters and must be declared as such -- that is what lets Grafana
    chart a request rate that stays correct across an app restart. The latency
    percentiles are point-in-time summaries, so they stay gauges. Anything else
    the app adds later is flattened generically rather than dropped.
    """
    reqs = reqs or {}
    total = reqs.get("total")
    if isinstance(total, (int, float)):
        m.add("notivelo_requests_total", total, {"env": env},
              "HTTP requests served since the app process started", mtype="counter")

    for code, n in (reqs.get("byStatus") or {}).items():
        if isinstance(n, (int, float)):
            m.add("notivelo_requests_by_status_total", n, {"env": env, "status": code},
                  "HTTP requests by status class since the app process started", mtype="counter")

    for stat, v in (reqs.get("latencyMs") or {}).items():
        if isinstance(v, (int, float)):
            m.add("notivelo_request_latency_ms", v, {"env": env, "stat": stat},
                  "Request latency percentiles reported by the app, in milliseconds")

    handled = {"total", "byStatus", "latencyMs", "since"}
    for key, val in reqs.items():
        if key in handled:
            continue
        if isinstance(val, (int, float)):
            m.add("notivelo_requests_other", val, {"env": env, "stat": key},
                  "Other request counters reported by the app")


# ----------------------------------------------------------- docker api

DOCKER_SOCK = os.environ.get("DOCKER_SOCK", "/var/run/docker.sock")


class _UHTTPConnection(__import__("http.client", fromlist=["HTTPConnection"]).HTTPConnection):
    """HTTPConnection that talks to a UNIX socket instead of TCP."""

    def __init__(self, sock_path, timeout=8):
        super().__init__("localhost", timeout=timeout)
        self.sock_path = sock_path

    def connect(self):
        import socket
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(self.timeout)
        s.connect(self.sock_path)
        self.sock = s


def docker_get(path):
    c = _UHTTPConnection(DOCKER_SOCK)
    try:
        c.request("GET", path)
        r = c.getresponse()
        body = r.read()
        if r.status != 200:
            raise RuntimeError(f"docker {path} -> {r.status}")
        return json.loads(body)
    finally:
        c.close()


def _container_stats(c):
    """Fetch one container's detail + stats. Run in a thread: each call blocks ~1s."""
    cid = c["Id"]
    detail = stats = None
    try:
        detail = docker_get(f"/containers/{cid}/json")
    except Exception:
        pass
    if c.get("State") == "running":
        try:
            stats = docker_get(f"/containers/{cid}/stats?stream=false")
        except Exception:
            pass
    return c, detail, stats


def collect_docker(m: Metrics):
    """Per-container CPU, memory, network and block IO straight from the Docker API.

    cAdvisor cannot read Docker 29's image store, so this reads the same cgroup
    numbers the daemon already aggregates. stream=false returns a single sample
    containing both the current and previous CPU reading, which is what makes a
    percentage computable from one request.
    """
    containers = docker_get("/containers/json?all=1")
    with ThreadPoolExecutor(max_workers=max(len(containers), 1)) as pool:
        results = list(pool.map(_container_stats, containers))

    for c, detail, stats in results:
        name = (c.get("Names") or ["/?"])[0].lstrip("/")
        L = {"container": name}
        state = c.get("State", "")
        m.add("notivelo_container_running", 1 if state == "running" else 0, L,
              "1 if the container is running")
        m.add("notivelo_container_state_info", 1,
              {"container": name, "state": state, "image": c.get("Image", ""),
               "status": c.get("Status", "")},
              "Container state, image and status as labels")

        try:
            st = (detail or {}).get("State") or {}
            if not st:
                raise ValueError("no detail")
            m.add("notivelo_container_restarts", st.get("RestartCount",
                  detail.get("RestartCount", 0)), L, "Times the container has restarted")
            started = st.get("StartedAt")
            ep = iso_to_epoch(started)
            if ep:
                m.add("notivelo_container_started_seconds", ep, L,
                      "Unix time the container last started")
            health = ((st.get("Health") or {}).get("Status")) or "none"
            m.add("notivelo_container_healthy", 1 if health == "healthy" else 0, L,
                  "1 if the container's healthcheck reports healthy")
            m.add("notivelo_container_health_info", 1, {"container": name, "health": health},
                  "Container healthcheck status as a label")
        except Exception:
            pass

        if state != "running" or not stats:
            continue

        cpu = stats.get("cpu_stats") or {}
        pre = stats.get("precpu_stats") or {}
        cu = (cpu.get("cpu_usage") or {}).get("total_usage")
        pu = (pre.get("cpu_usage") or {}).get("total_usage")
        if cu is not None:
            # Cumulative nanoseconds: Prometheus turns this into a rate itself,
            # which is more faithful than a pre-computed percentage.
            m.add("notivelo_container_cpu_seconds_total", round(cu / 1e9, 6), L,
                  "Total CPU seconds consumed by the container", mtype="counter")
        sys_d = (cpu.get("system_cpu_usage") or 0) - (pre.get("system_cpu_usage") or 0)
        if cu is not None and pu is not None and sys_d > 0:
            ncpu = cpu.get("online_cpus") or len((cpu.get("cpu_usage") or {}).get("percpu_usage") or []) or 1
            m.add("notivelo_container_cpu_percent", round((cu - pu) / sys_d * ncpu * 100, 3), L,
                  "Instantaneous container CPU percent (100 = one full core)")

        mem = stats.get("memory_stats") or {}
        stat = mem.get("stats") or {}
        # Docker's own "MEM USAGE" subtracts the page cache; raw usage alone
        # reads alarmingly high for anything doing file IO, such as SQLite.
        cache = stat.get("inactive_file", stat.get("total_inactive_file", 0)) or 0
        usage = mem.get("usage")
        if usage is not None:
            m.add("notivelo_container_memory_bytes", max(usage - cache, 0), L,
                  "Container memory in use, excluding reclaimable page cache")
            m.add("notivelo_container_memory_raw_bytes", usage, L,
                  "Container memory including page cache")
        if mem.get("limit"):
            m.add("notivelo_container_memory_limit_bytes", mem["limit"], L,
                  "Container memory limit")

        nets = stats.get("networks") or {}
        rx = sum((n.get("rx_bytes") or 0) for n in nets.values())
        tx = sum((n.get("tx_bytes") or 0) for n in nets.values())
        m.add("notivelo_container_network_rx_bytes_total", rx, L,
              "Bytes received by the container", mtype="counter")
        m.add("notivelo_container_network_tx_bytes_total", tx, L,
              "Bytes sent by the container", mtype="counter")

        bio = ((stats.get("blkio_stats") or {}).get("io_service_bytes_recursive")) or []
        reads = sum(e.get("value", 0) for e in bio if str(e.get("op", "")).lower() == "read")
        writes = sum(e.get("value", 0) for e in bio if str(e.get("op", "")).lower() == "write")
        m.add("notivelo_container_blkio_read_bytes_total", reads, L,
              "Bytes read from block devices", mtype="counter")
        m.add("notivelo_container_blkio_write_bytes_total", writes, L,
              "Bytes written to block devices", mtype="counter")

        m.add("notivelo_container_pids", (stats.get("pids_stats") or {}).get("current"), L,
              "Processes running inside the container")


# -------------------------------------------------------------- assemble

# Which collectors belong to which cadence.
FAST_COLLECTORS = ("health", "admin")
SLOW_COLLECTORS = ("sqlite", "files")


def build(group: str = "fast") -> Metrics:
    m = Metrics()
    if group == "fast":
        m.add("notivelo_exporter_build_info", 1, {"version": "2.0.0"}, "Exporter build info")

    if group != "fast":
        return _build_slow(m)

    start = time.time()
    try:
        collect_docker(m)
        ok = 1
    except Exception as e:
        ok = 0
        m.add("notivelo_collector_error_info", 1, {"env": "host", "collector": "docker", "error": str(e)[:160]},
              "Last error text from a failing collector")
    m.add("notivelo_collector_up", ok, {"env": "host", "collector": "docker"},
          "1 if this collector completed without error")
    m.add("notivelo_collector_duration_seconds", round(time.time() - start, 4),
          {"env": "host", "collector": "docker"}, "Seconds a collector took")

    _run(m, FAST_COLLECTORS)
    return m


def _build_slow(m: Metrics) -> Metrics:
    _run(m, SLOW_COLLECTORS)
    return m


COLLECTORS = {"sqlite": collect_sqlite, "postgres": collect_postgres, "files": collect_files,
              "health": collect_health, "admin": collect_admin}


def _run(m: Metrics, names) -> None:
    for env, cfg in ENVS.items():
        for label in names:
            # The database collector is published under the name of the backend
            # it really reads, so a dashboard can tell a Postgres read from a SQLite one.
            if label == "sqlite" and cfg.get("db") == "postgres":
                label = "postgres"
            start = time.time()
            try:
                COLLECTORS[label](m, env, cfg)
                ok = 1
            except Exception as e:  # one failing source must never blank the others
                ok = 0
                m.add("notivelo_collector_error_info", 1,
                      {"env": env, "collector": label, "error": str(e)[:160]},
                      "Last error text from a failing collector")
            m.add("notivelo_collector_up", ok, {"env": env, "collector": label},
                  "1 if this collector completed without error")
            m.add("notivelo_collector_duration_seconds", round(time.time() - start, 4),
                  {"env": env, "collector": label}, "Seconds a collector took")


# Per-group caches: a fast group refreshed on almost every scrape, and a slow
# group of database counts that are pointless to recompute every few seconds.
FAST_TTL = float(os.environ.get("FAST_TTL", "5"))
SLOW_TTL = float(os.environ.get("SLOW_TTL", "60"))

_groups = {
    "fast": {"at": 0.0, "ttl": FAST_TTL, "metrics": None},
    "slow": {"at": 0.0, "ttl": SLOW_TTL, "metrics": None},
}
_lock = threading.Lock()


def cached_body() -> str:
    with _lock:
        now_t = time.time()
        for name, g in _groups.items():
            if g["metrics"] is None or now_t - g["at"] > g["ttl"]:
                g["metrics"] = build(name)
                g["at"] = time.time()
        merged = Metrics()
        for name in ("fast", "slow"):
            merged.merge(_groups[name]["metrics"])
        return merged.render()


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?")[0] not in ("/metrics", "/"):
            self.send_error(404)
            return
        try:
            body = cached_body().encode()
        except Exception as e:
            self.send_error(500, str(e)[:200])
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass  # journald already records the unit; per-scrape lines are just noise


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
