#!/usr/bin/env python3
"""
Kept Local Direct-to-Disk & Persistent Job Database Host
========================================================
Runs locally on 127.0.0.1 (default port 8765) to provide:
  1. Persistent SQLite job state (Instagram_Archive/Database/kept_jobs.db)
     independent of Phase 1/2 archive.db.
  2. Atomic direct-to-disk media writing (.part -> verify -> final path)
     inside Instagram_Archive/<Account_1|Account_2>/<Reels|Posts|Thumbnails|Metadata>/.
  3. Startup reconciliation of disk files against SQLite records after Chrome
     or Windows restarts / sleep.
  4. Storage estimation & live per-account + combined dashboard stats.
  5. Optional non-blocking ZIP creation from verified completed files on disk.

Zero Instagram cookies or credentials are ever handled by this host.
"""

from __future__ import annotations

import hashlib
import http.server
import json
import os
import re
import shutil
import sqlite3
import threading
import time
import urllib.parse
import zipfile
from pathlib import Path
from typing import Any


DEFAULT_ARCHIVE_ROOT = Path(__file__).resolve().parents[3] / "Instagram_Archive"
SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._-]+")


def safe_segment(value: str, fallback: str = "unknown") -> str:
    cleaned = SAFE_NAME_RE.sub("_", str(value or "").strip()).strip("._")
    return cleaned or fallback


def init_db(db_path: Path) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    if db_path.is_file() and db_path.stat().st_size > 0:
        bak = db_path.with_name(f"{db_path.name}.bak")
        if not bak.exists():
            shutil.copy2(db_path, bak)
    conn = sqlite3.connect(str(db_path), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS jobs (
            job_id TEXT PRIMARY KEY,
            account_id TEXT NOT NULL,
            mode TEXT NOT NULL,
            export_type TEXT,
            collections_json TEXT,
            status TEXT NOT NULL DEFAULT 'queued',
            total_posts INTEGER NOT NULL DEFAULT 0,
            discovery_ms REAL NOT NULL DEFAULT 0,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL
        );

        CREATE TABLE IF NOT EXISTS job_items (
            item_key TEXT PRIMARY KEY,
            job_id TEXT NOT NULL,
            batch_id TEXT NOT NULL DEFAULT 'batch_001',
            batch_num INTEGER NOT NULL DEFAULT 1,
            seq_num INTEGER NOT NULL DEFAULT 0,
            account_id TEXT NOT NULL,
            ig_post_id TEXT,
            shortcode TEXT NOT NULL,
            archive_id TEXT,
            original_url TEXT,
            creator TEXT,
            saved_at_raw TEXT,
            media_type TEXT NOT NULL DEFAULT 'video',
            file_role TEXT NOT NULL DEFAULT 'primary',
            rendition_json TEXT,
            dest_path TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'queued',
            expected_size INTEGER NOT NULL DEFAULT 0,
            actual_size INTEGER NOT NULL DEFAULT 0,
            sha256 TEXT,
            retry_count INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            completed_at REAL,
            updated_at REAL NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_job_items_job ON job_items(job_id);
        CREATE INDEX IF NOT EXISTS idx_job_items_acct_status ON job_items(account_id, status);
        CREATE INDEX IF NOT EXISTS idx_job_items_shortcode ON job_items(account_id, shortcode);
        """
    )
    job_cols = {r[1] for r in conn.execute("PRAGMA table_info(jobs)").fetchall()}
    for col, ddl in [("export_type", "TEXT"), ("collections_json", "TEXT")]:
        if col not in job_cols:
            conn.execute(f"ALTER TABLE jobs ADD COLUMN {col} {ddl}")
    existing_cols = {r[1] for r in conn.execute("PRAGMA table_info(job_items)").fetchall()}
    for col, ddl in [
        ("batch_num", "INTEGER NOT NULL DEFAULT 1"),
        ("seq_num", "INTEGER NOT NULL DEFAULT 0"),
        ("creator", "TEXT"),
        ("saved_at_raw", "TEXT"),
    ]:
        if col not in existing_cols:
            conn.execute(f"ALTER TABLE job_items ADD COLUMN {col} {ddl}")
    conn.commit()
    return conn


class KeptArchiveHost:
    def __init__(self, archive_root: Path | str = DEFAULT_ARCHIVE_ROOT, db_path: Path | str | None = None):
        self.archive_root = Path(archive_root)
        self.db_path = Path(db_path) if db_path else (self.archive_root / "Database" / "kept_jobs.db")
        self.lock = threading.RLock()
        self._item_locks: dict[str, threading.Lock] = {}
        self.conn = init_db(self.db_path)
        with self.lock:
            self.conn.execute(
                """
                CREATE TABLE IF NOT EXISTS bridge_commands (
                    command_id TEXT PRIMARY KEY,
                    dedupe_key TEXT NOT NULL UNIQUE,
                    account_id TEXT NOT NULL,
                    urls_json TEXT NOT NULL,
                    options_json TEXT NOT NULL DEFAULT '{}',
                    status TEXT NOT NULL DEFAULT 'awaiting_approval',
                    detail TEXT NOT NULL DEFAULT '',
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                )
                """
            )
            self.conn.commit()
        self.reconcile_on_startup()

    def _get_item_lock(self, item_key: str) -> threading.Lock:
        with self.lock:
            lk = self._item_locks.get(item_key)
            if lk is None:
                lk = threading.Lock()
                self._item_locks[item_key] = lk
            return lk

    def close(self) -> None:
        with self.lock:
            self.conn.close()

    def resolve_dest_path(
        self,
        account_id: str,
        archive_id: str | None,
        shortcode: str,
        media_type: str,
        file_role: str = "primary",
        ext: str = "mp4",
        slot: int = 1,
    ) -> Path:
        acct = safe_segment(account_id or "Account_1", "Account_1")
        ident = safe_segment(archive_id or shortcode, shortcode)
        ext_clean = safe_segment(ext.lstrip("."), "mp4").lower()
        if file_role == "thumb":
            sub = "Thumbnails"
            fname = f"{ident}_{slot:02d}_thumb.{ext_clean}"
        elif file_role == "metadata":
            sub = "Metadata"
            fname = f"{ident}_caption.{ext_clean}"
        elif media_type in ("image", "photo") or ext_clean in ("jpg", "jpeg", "png", "webp"):
            sub = "Posts"
            fname = f"{ident}_{slot:02d}.{ext_clean}" if slot > 1 else f"{ident}.{ext_clean}"
        else:
            sub = "Reels"
            fname = f"{ident}_{slot:02d}.{ext_clean}" if slot > 1 else f"{ident}.{ext_clean}"
        target = (self.archive_root / acct / sub / fname).resolve()
        if self.archive_root.resolve() not in target.parents:
            raise ValueError("Path traversal rejected")
        return target

    def reconcile_on_startup(self) -> dict[str, int]:
        """Reconcile SQLite rows against files on disk after Chrome/Windows restart."""
        stats = {"reset_in_progress": 0, "missing_requeued": 0, "verified_kept": 0, "stale_parts_removed": 0}
        now = time.time()
        with self.lock:
            # 1. Any item left in 'downloading', 'verifying', or 'discovering' when process died becomes 'interrupted'
            cur = self.conn.execute(
                "UPDATE job_items SET status = 'interrupted', updated_at = ? WHERE status IN ('downloading', 'verifying', 'discovering')",
                (now,),
            )
            stats["reset_in_progress"] = cur.rowcount

            # 2. Verify 'completed' rows actually exist on disk with non-zero matching size
            rows = self.conn.execute("SELECT item_key, dest_path, actual_size FROM job_items WHERE status = 'completed'").fetchall()
            for r in rows:
                p = Path(r["dest_path"])
                if not p.is_file() or p.stat().st_size == 0 or (r["actual_size"] > 0 and p.stat().st_size != r["actual_size"]):
                    self.conn.execute(
                        "UPDATE job_items SET status = 'pending', last_error = 'File missing or size mismatch on startup reconciliation', updated_at = ? WHERE item_key = ?",
                        (now, r["item_key"]),
                    )
                    stats["missing_requeued"] += 1
                else:
                    stats["verified_kept"] += 1

            # 3. Clean up orphaned zero-byte .part files
            if self.archive_root.exists():
                for part in self.archive_root.rglob("*.part"):
                    try:
                        if part.stat().st_size == 0:
                            part.unlink()
                            stats["stale_parts_removed"] += 1
                    except OSError:
                        pass
            # 4. Mark in-flight bridge commands as interrupted so they are never silently executed twice
            try:
                self.conn.execute(
                    "UPDATE bridge_commands SET status = 'interrupted', updated_at = ? WHERE status IN ('dispatched', 'running')",
                    (now,),
                )
            except sqlite3.OperationalError:
                pass
            self.conn.commit()
        return stats

    def enqueue_command(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Validate and persist a URL-list command (requires explicit approval before dispatch)."""
        ig_re = re.compile(r"^https://www\.instagram\.com/(reel|p|tv)/([A-Za-z0-9_-]{6,20})/?$")
        raw_urls = payload.get("urls") or []
        if not isinstance(raw_urls, list) or not raw_urls:
            raise ValueError("urls must be a non-empty list")
        valid_urls: list[str] = []
        seen: set[str] = set()
        for u in raw_urls:
            s = str(u or "").strip()
            if not ig_re.match(s):
                raise ValueError(f"Invalid Instagram URL rejected: {s}")
            if s not in seen:
                seen.add(s)
                valid_urls.append(s)
        acct = safe_segment(payload.get("account_id") or "", "")
        if acct not in ("Account_1", "Account_2"):
            raise ValueError("account_id must be Account_1 or Account_2")
        options = payload.get("options") if isinstance(payload.get("options"), dict) else {}
        approved = bool(payload.get("approved", False))
        dedupe_src = f"{acct}|" + "|".join(sorted(valid_urls))
        dedupe_key = hashlib.sha256(dedupe_src.encode("utf-8")).hexdigest()
        command_id = str(payload.get("command_id") or f"cmd_{dedupe_key[:12]}")
        status = "pending" if approved else "awaiting_approval"
        now = time.time()
        with self.lock:
            existing = self.conn.execute(
                "SELECT command_id, status FROM bridge_commands WHERE dedupe_key = ? OR command_id = ?",
                (dedupe_key, command_id),
            ).fetchone()
            if existing:
                return {"ok": True, "duplicate": True, "command_id": existing["command_id"], "status": existing["status"]}
            self.conn.execute(
                """
                INSERT INTO bridge_commands(command_id, dedupe_key, account_id, urls_json, options_json, status, created_at, updated_at)
                VALUES(?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (command_id, dedupe_key, acct, json.dumps(valid_urls), json.dumps(options), status, now, now),
            )
            self.conn.commit()
        return {"ok": True, "duplicate": False, "command_id": command_id, "status": status, "url_count": len(valid_urls)}

    def approve_command(self, command_id: str) -> dict[str, Any]:
        now = time.time()
        with self.lock:
            cur = self.conn.execute(
                "UPDATE bridge_commands SET status = 'pending', updated_at = ? WHERE command_id = ? AND status = 'awaiting_approval'",
                (now, command_id),
            )
            self.conn.commit()
            if cur.rowcount == 0:
                row = self.conn.execute("SELECT status FROM bridge_commands WHERE command_id = ?", (command_id,)).fetchone()
                if not row:
                    raise ValueError(f"Unknown command_id: {command_id}")
                return {"ok": False, "command_id": command_id, "status": row["status"], "error": "Command not awaiting_approval"}
        return {"ok": True, "command_id": command_id, "status": "pending"}

    def next_command(self) -> dict[str, Any]:
        """Atomically claim the oldest approved 'pending' command (marking it 'dispatched')."""
        now = time.time()
        with self.lock:
            row = self.conn.execute(
                "SELECT * FROM bridge_commands WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1"
            ).fetchone()
            if not row:
                return {"ok": True, "command": None}
            self.conn.execute(
                "UPDATE bridge_commands SET status = 'dispatched', updated_at = ? WHERE command_id = ?",
                (now, row["command_id"]),
            )
            self.conn.commit()
            return {
                "ok": True,
                "command": {
                    "command_id": row["command_id"],
                    "account_id": row["account_id"],
                    "urls": json.loads(row["urls_json"]),
                    "options": json.loads(row["options_json"]),
                    "status": "dispatched",
                },
            }

    def ack_command(self, command_id: str, status: str, detail: str = "") -> dict[str, Any]:
        if status not in ("running", "completed", "failed", "interrupted"):
            raise ValueError(f"Unsupported ack status: {status}")
        now = time.time()
        with self.lock:
            cur = self.conn.execute(
                "UPDATE bridge_commands SET status = ?, detail = ?, updated_at = ? WHERE command_id = ?",
                (status, str(detail or ""), now, command_id),
            )
            self.conn.commit()
            if cur.rowcount == 0:
                raise ValueError(f"Unknown command_id: {command_id}")
        return {"ok": True, "command_id": command_id, "status": status}

    def list_commands(self) -> dict[str, Any]:
        with self.lock:
            rows = [dict(r) for r in self.conn.execute("SELECT * FROM bridge_commands ORDER BY created_at DESC LIMIT 50").fetchall()]
        return {"ok": True, "commands": rows}

    def register_job(self, payload: dict[str, Any]) -> dict[str, Any]:
        job_id = str(payload["job_id"])
        account_id = safe_segment(payload.get("account_id") or "Account_1", "Account_1")
        mode = str(payload.get("mode") or "urlList")
        items = payload.get("items") or []
        now = time.time()

        skipped_completed = 0
        pending_keys = []
        force_redownload = bool(payload.get("force_redownload", False))

        with self.lock:
            self.conn.execute(
                """
                INSERT INTO jobs(job_id, account_id, mode, status, total_posts, discovery_ms, created_at, updated_at)
                VALUES(?, ?, ?, 'running', ?, ?, ?, ?)
                ON CONFLICT(job_id) DO UPDATE SET status='running', total_posts=excluded.total_posts, updated_at=excluded.updated_at
                """,
                (job_id, account_id, mode, len(items), float(payload.get("discovery_ms") or 0), now, now),
            )

            for idx, it in enumerate(items, start=1):
                shortcode = str(it["shortcode"])
                file_role = str(it.get("file_role") or "primary")
                slot = int(it.get("slot") or 1)
                seq_num = int(it.get("seq_num") or idx)
                item_key = f"{account_id}:{shortcode}:{file_role}:{slot}"

                existing = self.conn.execute(
                    "SELECT status, dest_path, actual_size, sha256 FROM job_items WHERE item_key = ?",
                    (item_key,),
                ).fetchone()

                if not force_redownload and existing and existing["status"] == "completed":
                    p = Path(existing["dest_path"])
                    if p.is_file() and p.stat().st_size > 0:
                        skipped_completed += 1
                        continue

                dest_path = self.resolve_dest_path(
                    account_id=account_id,
                    archive_id=it.get("archive_id"),
                    shortcode=shortcode,
                    media_type=str(it.get("media_type") or "video"),
                    file_role=file_role,
                    ext=str(it.get("ext") or "mp4"),
                    slot=slot,
                )

                self.conn.execute(
                    """
                    INSERT INTO job_items(
                        item_key, job_id, batch_id, seq_num, account_id, ig_post_id, shortcode, archive_id,
                        original_url, creator, saved_at_raw, media_type, file_role, rendition_json, dest_path, status,
                        expected_size, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
                    ON CONFLICT(item_key) DO UPDATE SET
                        job_id=excluded.job_id,
                        batch_id=excluded.batch_id,
                        seq_num=CASE WHEN excluded.seq_num > 0 THEN excluded.seq_num ELSE job_items.seq_num END,
                        creator=COALESCE(excluded.creator, job_items.creator),
                        saved_at_raw=COALESCE(excluded.saved_at_raw, job_items.saved_at_raw),
                        rendition_json=COALESCE(excluded.rendition_json, job_items.rendition_json),
                        expected_size=CASE WHEN excluded.expected_size > 0 THEN excluded.expected_size ELSE job_items.expected_size END,
                        status='pending',
                        updated_at=excluded.updated_at
                    """,
                    (
                        item_key,
                        job_id,
                        str(it.get("batch_id") or "batch_001"),
                        seq_num,
                        account_id,
                        it.get("ig_post_id"),
                        shortcode,
                        it.get("archive_id"),
                        it.get("original_url"),
                        it.get("creator"),
                        it.get("saved_at_raw"),
                        str(it.get("media_type") or "video"),
                        file_role,
                        json.dumps(it.get("rendition")) if it.get("rendition") is not None else None,
                        str(dest_path),
                        int(it.get("expected_size") or 0),
                        now,
                    ),
                )
                pending_keys.append(item_key)

            self.conn.commit()

        return {
            "ok": True,
            "job_id": job_id,
            "account_id": account_id,
            "registered": len(items),
            "skipped_completed": skipped_completed,
            "pending_count": len(pending_keys),
            "pending_keys": pending_keys,
        }

    def write_verified_file(
        self,
        item_key: str,
        data: bytes,
        expected_sha256: str | None = None,
        offset: int = 0,
        final: bool = True,
    ) -> dict[str, Any]:
        """
        Atomically write verified bytes (or append a Range chunk at `offset` to `.part`).
        Disk I/O and SHA-256 run outside `self.lock` so concurrent disk writers do not serialize.
        """
        item_lock = self._get_item_lock(item_key)
        with item_lock:
            with self.lock:
                row = self.conn.execute("SELECT dest_path FROM job_items WHERE item_key = ?", (item_key,)).fetchone()
                if not row:
                    raise KeyError(f"Unknown item_key: {item_key}")
                dest = Path(row["dest_path"])

            dest.parent.mkdir(parents=True, exist_ok=True)
            part = dest.with_suffix(dest.suffix + ".part")

            if offset == 0:
                with open(part, "wb") as f:
                    f.write(data)
            else:
                mode = "r+b" if part.exists() else "wb"
                with open(part, mode) as f:
                    f.seek(offset)
                    f.write(data)

            now = time.time()
            if not final:
                psize = part.stat().st_size
                with self.lock:
                    self.conn.execute(
                        "UPDATE job_items SET status = 'downloading', actual_size = ?, updated_at = ? WHERE item_key = ?",
                        (psize, now, item_key),
                    )
                    self.conn.commit()
                return {"ok": True, "item_key": item_key, "partial_size": psize, "status": "downloading"}

            actual_size = part.stat().st_size
            if actual_size == 0:
                part.unlink(missing_ok=True)
                with self.lock:
                    self.conn.execute(
                        "UPDATE job_items SET status = 'failed', retry_count = retry_count + 1, last_error = 'Empty file rejected', updated_at = ? WHERE item_key = ?",
                        (now, item_key),
                    )
                    self.conn.commit()
                raise ValueError("Empty file rejected")

            if offset == 0:
                digest = hashlib.sha256(data).hexdigest()
            else:
                h = hashlib.sha256()
                with open(part, "rb") as f:
                    while chunk := f.read(65536):
                        h.update(chunk)
                digest = h.hexdigest()

            if expected_sha256 and digest.lower() != expected_sha256.lower():
                part.unlink(missing_ok=True)
                with self.lock:
                    self.conn.execute(
                        "UPDATE job_items SET status = 'failed', retry_count = retry_count + 1, last_error = 'SHA-256 mismatch', updated_at = ? WHERE item_key = ?",
                        (now, item_key),
                    )
                    self.conn.commit()
                raise ValueError("SHA-256 mismatch")

            os.replace(part, dest)
            with self.lock:
                self.conn.execute(
                    """
                    UPDATE job_items
                    SET status = 'completed', actual_size = ?, sha256 = ?, last_error = NULL, completed_at = ?, updated_at = ?
                    WHERE item_key = ?
                    """,
                    (actual_size, digest, now, now, item_key),
                )
                self.conn.commit()
            return {"ok": True, "item_key": item_key, "dest_path": str(dest), "actual_size": actual_size, "sha256": digest, "status": "completed"}

    def mark_item_failed(self, item_key: str, error: str, manual_required: bool = False) -> None:
        now = time.time()
        status = "manual_required" if manual_required else "failed"
        with self.lock:
            self.conn.execute(
                "UPDATE job_items SET status = ?, retry_count = retry_count + 1, last_error = ?, updated_at = ? WHERE item_key = ?",
                (status, str(error)[:500], now, item_key),
            )
            self.conn.commit()

    def resume_job(self, job_id: str, verify_checksums: bool = True) -> dict[str, Any]:
        """Verify completed files on disk, skip valid ones, and requeue missing/corrupt/interrupted/failed."""
        now = time.time()
        skipped = 0
        requeued = []
        with self.lock:
            job_row = self.conn.execute("SELECT status FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
            if job_row and job_row["status"] == "cancelled":
                return {"ok": False, "job_id": job_id, "error": "Cannot resume a cancelled job"}
            rows = self.conn.execute("SELECT * FROM job_items WHERE job_id = ? ORDER BY seq_num ASC", (job_id,)).fetchall()
            for r in rows:
                if r["status"] == "completed":
                    p = Path(r["dest_path"])
                    valid = p.is_file() and p.stat().st_size > 0 and (r["actual_size"] == 0 or p.stat().st_size == r["actual_size"])
                    if valid and verify_checksums and r["sha256"]:
                        h = hashlib.sha256()
                        with open(p, "rb") as f:
                            while chunk := f.read(65536):
                                h.update(chunk)
                        if h.hexdigest().lower() != str(r["sha256"]).lower():
                            valid = False
                    if valid:
                        skipped += 1
                        continue
                self.conn.execute(
                    "UPDATE job_items SET status = 'pending', updated_at = ? WHERE item_key = ?",
                    (now, r["item_key"]),
                )
                requeued.append(r["item_key"])
            self.conn.execute("UPDATE jobs SET status = 'running', updated_at = ? WHERE job_id = ?", (now, job_id))
            self.conn.commit()
        return {"ok": True, "job_id": job_id, "skipped_completed": skipped, "requeued_count": len(requeued), "requeued_keys": requeued}

    def retry_job_items(self, job_id: str, shortcodes: list[str] | None = None) -> dict[str, Any]:
        now = time.time()
        with self.lock:
            if shortcodes:
                placeholders = ",".join("?" for _ in shortcodes)
                cur = self.conn.execute(
                    f"UPDATE job_items SET status = 'pending', updated_at = ? WHERE job_id = ? AND shortcode IN ({placeholders}) AND status != 'completed'",
                    [now, job_id, *shortcodes],
                )
            else:
                cur = self.conn.execute(
                    "UPDATE job_items SET status = 'pending', updated_at = ? WHERE job_id = ? AND status IN ('failed', 'interrupted', 'manual_required')",
                    (now, job_id),
                )
            self.conn.execute("UPDATE jobs SET status = 'running', updated_at = ? WHERE job_id = ?", (now, job_id))
            self.conn.commit()
            return {"ok": True, "job_id": job_id, "retried": cur.rowcount}

    def reconcile_recovered_folder(
        self,
        folder_path: str | Path,
        account_id: str,
        archive_db_path: str | Path | None = None,
    ) -> dict[str, Any]:
        """Selectively register verified media for exclusive account_id shortcodes without moving files."""
        root = Path(folder_path)
        acct = safe_segment(account_id, "Account_1")
        sc_re = re.compile(r"[\\/]\d+_[^\\/]+_([A-Za-z0-9_-]{6,20})$")
        now = time.time()

        db_p = Path(archive_db_path) if archive_db_path else (self.archive_root / "Database" / "archive.db")
        acct_shortcodes: set[str] = set()
        other_shortcodes: set[str] = set()
        use_db_filter = db_p.is_file()
        if use_db_filter:
            ro_conn = sqlite3.connect(f"file:{db_p.as_posix()}?mode=ro", uri=True)
            try:
                for sc_val, acct_val in ro_conn.execute(
                    "SELECT instagram_shortcode, account_id FROM media_items WHERE instagram_shortcode IS NOT NULL"
                ):
                    if str(acct_val) == acct:
                        acct_shortcodes.add(str(sc_val))
                    else:
                        other_shortcodes.add(str(sc_val))
            finally:
                ro_conn.close()

        registered = 0
        skipped_caption_only: list[str] = []
        skipped_ambiguous: list[str] = []
        skipped_unmatched: list[str] = []
        failed: list[str] = []

        with self.lock:
            for dirpath, _, filenames in os.walk(root):
                m = sc_re.search(dirpath)
                if not m:
                    continue
                sc = m.group(1)
                if use_db_filter:
                    if sc in acct_shortcodes and sc in other_shortcodes:
                        skipped_ambiguous.append(sc)
                        continue
                    if sc not in acct_shortcodes:
                        skipped_unmatched.append(sc)
                        continue

                media_found = False
                for fn in filenames:
                    low = fn.lower()
                    if low.endswith(".mp4"):
                        role, mtype = "primary", "video"
                    elif low.endswith((".jpg", ".jpeg", ".png", ".webp")) and not low.endswith("_thumb.jpg"):
                        role, mtype = "primary", "image"
                    else:
                        continue
                    p = Path(dirpath) / fn
                    try:
                        sz = p.stat().st_size
                        if sz <= 0:
                            continue
                        h = hashlib.sha256()
                        with open(p, "rb") as f:
                            while chunk := f.read(65536):
                                h.update(chunk)
                        digest = h.hexdigest()
                    except OSError:
                        failed.append(sc)
                        continue
                    media_found = True
                    key = f"{acct}:{sc}:{role}:1"
                    self.conn.execute(
                        """
                        INSERT INTO job_items(item_key, job_id, account_id, shortcode, media_type, file_role, dest_path, status, actual_size, sha256, completed_at, updated_at)
                        VALUES(?, 'recovered_import', ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?)
                        ON CONFLICT(item_key) DO NOTHING
                        """,
                        (key, acct, sc, mtype, role, str(p), sz, digest, now, now),
                    )
                    registered += 1
                if not media_found:
                    skipped_caption_only.append(sc)
            self.conn.commit()
        return {
            "ok": True,
            "account_id": acct,
            "registered": registered,
            "imported": registered,
            "skipped_caption_only": skipped_caption_only,
            "skipped_ambiguous": skipped_ambiguous,
            "skipped_unmatched": skipped_unmatched,
            "failed": failed,
        }

    def pause_job(self, job_id: str) -> dict[str, Any]:
        self.set_job_status(job_id, "paused")
        return {"ok": True, "job_id": job_id, "status": "paused"}

    def cancel_job(self, job_id: str) -> dict[str, Any]:
        self.set_job_status(job_id, "cancelled")
        return {"ok": True, "job_id": job_id, "status": "cancelled"}

    def set_job_status(self, job_id: str, status: str) -> None:
        now = time.time()
        with self.lock:
            self.conn.execute("UPDATE jobs SET status = ?, updated_at = ? WHERE job_id = ?", (status, now, job_id))
            if status in ("paused", "cancelled"):
                self.conn.execute(
                    "UPDATE job_items SET status = ?, updated_at = ? WHERE job_id = ? AND status IN ('pending', 'downloading')",
                    (status, now, job_id),
                )
            elif status == "running":
                self.conn.execute(
                    "UPDATE job_items SET status = 'pending', updated_at = ? WHERE job_id = ? AND status = 'paused'",
                    (now, job_id),
                )
            self.conn.commit()

    def get_dashboard(self) -> dict[str, Any]:
        with self.lock:
            rows = self.conn.execute("SELECT * FROM job_items").fetchall()
            jobs = [dict(r) for r in self.conn.execute("SELECT * FROM jobs ORDER BY created_at DESC LIMIT 20").fetchall()]

        def summarize(subset: list[sqlite3.Row]) -> dict[str, Any]:
            posts = {(r["account_id"], r["shortcode"]) for r in subset}
            completed = [r for r in subset if r["status"] == "completed"]
            pending = [r for r in subset if r["status"] in ("pending", "discovering", "downloading", "verifying", "paused", "interrupted")]
            failed = [r for r in subset if r["status"] == "failed"]

            actual_bytes = sum(int(r["actual_size"] or 0) for r in completed)
            est_remaining_bytes = 0
            unknown_size_count = 0
            for r in pending:
                exp = int(r["expected_size"] or 0)
                if exp > 0:
                    est_remaining_bytes += exp
                else:
                    unknown_size_count += 1

            est_total_bytes = actual_bytes + est_remaining_bytes
            total_files = len(subset)
            pct = round((len(completed) / total_files) * 100, 2) if total_files else 0.0

            return {
                "total_posts": len(posts),
                "total_expected_files": total_files,
                "completed_files": len(completed),
                "pending_files": len(pending),
                "failed_files": len(failed),
                "videos_downloaded": sum(1 for r in completed if r["file_role"] == "primary" and r["media_type"] == "video"),
                "images_downloaded": sum(1 for r in completed if r["file_role"] == "primary" and r["media_type"] != "video"),
                "thumbnails_downloaded": sum(1 for r in completed if r["file_role"] == "thumb"),
                "metadata_files": sum(1 for r in completed if r["file_role"] == "metadata"),
                "actual_bytes": actual_bytes,
                "actual_mb": round(actual_bytes / (1024 * 1024), 2),
                "actual_gb": round(actual_bytes / (1024 ** 3), 4),
                "estimated_remaining_bytes": est_remaining_bytes,
                "estimated_remaining_gb": round(est_remaining_bytes / (1024 ** 3), 4),
                "estimated_total_bytes": est_total_bytes,
                "estimated_total_gb": round(est_total_bytes / (1024 ** 3), 4),
                "unknown_size_count": unknown_size_count,
                "progress_pct": pct,
            }

        by_account: dict[str, Any] = {}
        accounts = sorted({r["account_id"] for r in rows})
        for acct in accounts:
            by_account[acct] = summarize([r for r in rows if r["account_id"] == acct])

        self.archive_root.mkdir(parents=True, exist_ok=True)
        du = shutil.disk_usage(self.archive_root)
        combined = summarize(rows)
        disk_free_gb = round(du.free / (1024 ** 3), 2)
        exceeds_free = combined["estimated_remaining_bytes"] > du.free

        return {
            "combined": combined,
            "accounts": by_account,
            "disk_free_bytes": du.free,
            "disk_free_gb": disk_free_gb,
            "exceeds_free_space": exceeds_free,
            "recent_jobs": jobs,
            "db_path": str(self.db_path),
            "archive_root": str(self.archive_root),
        }

    def get_ledger(
        self,
        account_id: str | None = None,
        status: str | None = None,
        query: str | None = None,
        page: int = 1,
        page_size: int = 50,
    ) -> dict[str, Any]:
        clauses = ["file_role = 'primary'"]
        params: list[Any] = []
        if account_id:
            clauses.append("account_id = ?")
            params.append(account_id)
        if status:
            clauses.append("status = ?")
            params.append(status)
        if query:
            like = f"%{query.strip()}%"
            clauses.append("(shortcode LIKE ? OR archive_id LIKE ? OR COALESCE(creator, '') LIKE ?)")
            params.extend([like, like, like])

        where = " AND ".join(clauses)
        offset = max(0, (max(1, page) - 1) * max(1, page_size))

        with self.lock:
            total = self.conn.execute(f"SELECT COUNT(*) FROM job_items WHERE {where}", params).fetchone()[0]
            rows = [
                dict(r)
                for r in self.conn.execute(
                    f"""
                    SELECT seq_num, account_id, shortcode, archive_id, creator, media_type,
                           expected_size, actual_size, status, retry_count, last_error, completed_at
                    FROM job_items
                    WHERE {where}
                    ORDER BY seq_num ASC, rowid ASC
                    LIMIT ? OFFSET ?
                    """,
                    [*params, page_size, offset],
                ).fetchall()
            ]
            last_completed = self.conn.execute(
                "SELECT seq_num, account_id, shortcode, archive_id, completed_at FROM job_items WHERE file_role='primary' AND status='completed' ORDER BY completed_at DESC LIMIT 1"
            ).fetchone()
            next_pending = self.conn.execute(
                "SELECT seq_num, account_id, shortcode, archive_id, status FROM job_items WHERE file_role='primary' AND status IN ('pending','interrupted','failed') ORDER BY seq_num ASC, rowid ASC LIMIT 1"
            ).fetchone()

        return {
            "total": total,
            "page": max(1, page),
            "page_size": max(1, page_size),
            "items": rows,
            "last_completed": dict(last_completed) if last_completed else None,
            "next_pending": dict(next_pending) if next_pending else None,
        }

    def estimate_selection(self, payload: dict[str, Any]) -> dict[str, Any]:
        items = payload.get("items") or []
        force_redownload = bool(payload.get("force_redownload", False))
        to_download = 0
        skipped = 0
        est_bytes = 0
        unknown = 0
        with self.lock:
            for it in items:
                acct = safe_segment(it.get("account_id") or payload.get("account_id") or "Account_1", "Account_1")
                key = f"{acct}:{it['shortcode']}:{it.get('file_role') or 'primary'}:{int(it.get('slot') or 1)}"
                existing = self.conn.execute("SELECT status, dest_path FROM job_items WHERE item_key = ?", (key,)).fetchone()
                if not force_redownload and existing and existing["status"] == "completed" and Path(existing["dest_path"]).is_file():
                    skipped += 1
                    continue
                to_download += 1
                exp = int(it.get("expected_size") or 0)
                if exp > 0:
                    est_bytes += exp
                else:
                    unknown += 1

        self.archive_root.mkdir(parents=True, exist_ok=True)
        du = shutil.disk_usage(self.archive_root)
        return {
            "items_to_download": to_download,
            "skipped_completed": skipped,
            "estimated_bytes": est_bytes,
            "estimated_gb": round(est_bytes / (1024 ** 3), 4),
            "unknown_size_count": unknown,
            "disk_free_gb": round(du.free / (1024 ** 3), 2),
            "exceeds_free_space": est_bytes > du.free,
        }

    def export_optional_zip(
        self,
        zip_name: str,
        account_id: str | None = None,
        batch_id: str | None = None,
        shortcodes: list[str] | None = None,
    ) -> dict[str, Any]:
        """Build an optional STORE ZIP directly from verified completed files on disk."""
        clauses = ["status = 'completed'"]
        params: list[Any] = []
        if account_id:
            clauses.append("account_id = ?")
            params.append(account_id)
        if batch_id:
            clauses.append("batch_id = ?")
            params.append(batch_id)
        if shortcodes:
            placeholders = ",".join("?" for _ in shortcodes)
            clauses.append(f"shortcode IN ({placeholders})")
            params.extend(shortcodes)

        with self.lock:
            rows = self.conn.execute(
                f"SELECT account_id, shortcode, archive_id, dest_path FROM job_items WHERE {' AND '.join(clauses)}",
                params,
            ).fetchall()

        out_dir = self.archive_root / "Reports" / "Optional_ZIPs"
        out_dir.mkdir(parents=True, exist_ok=True)
        safe_zip = safe_segment(zip_name.replace(".zip", ""), "Kept_Export") + ".zip"
        out_zip = out_dir / safe_zip

        written = 0
        with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_STORED) as zf:
            for r in rows:
                p = Path(r["dest_path"])
                if p.is_file():
                    arcname = f"{r['account_id']}/{p.parent.name}/{p.name}"
                    zf.write(p, arcname=arcname)
                    written += 1

        return {"ok": True, "zip_path": str(out_zip), "files_included": written}


def make_handler(host_obj: KeptArchiveHost):
    class Handler(http.server.BaseHTTPRequestHandler):
        def _send(self, code: int, obj: Any) -> None:
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Item-Key, X-Expected-Sha256, X-Offset, X-Final")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self) -> None:
            self._send(200, {"ok": True})

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/health":
                self._send(200, {"ok": True, "archive_root": str(host_obj.archive_root), "db_path": str(host_obj.db_path)})
                return
            if parsed.path == "/dashboard":
                self._send(200, host_obj.get_dashboard())
                return
            if parsed.path == "/ledger":
                qs = urllib.parse.parse_qs(parsed.query)
                res = host_obj.get_ledger(
                    account_id=qs.get("account_id", [None])[0],
                    status=qs.get("status", [None])[0],
                    query=qs.get("q", [None])[0],
                    page=int(qs.get("page", ["1"])[0]),
                    page_size=int(qs.get("page_size", ["50"])[0]),
                )
                self._send(200, res)
                return
            if parsed.path == "/commands/next":
                self._send(200, host_obj.next_command())
                return
            if parsed.path == "/commands/list":
                self._send(200, host_obj.list_commands())
                return
            self._send(404, {"error": "Not found"})

        def do_POST(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length > 0 else b""
            try:
                if parsed.path == "/write":
                    item_key = urllib.parse.unquote(self.headers.get("X-Item-Key") or "")
                    sha = self.headers.get("X-Expected-Sha256") or None
                    offset = int(self.headers.get("X-Offset") or 0)
                    final = (self.headers.get("X-Final") or "true").lower() != "false"
                    res = host_obj.write_verified_file(item_key, raw, expected_sha256=sha, offset=offset, final=final)
                    self._send(200, res)
                    return

                payload = json.loads(raw.decode("utf-8")) if raw else {}
                if parsed.path == "/jobs/register":
                    self._send(200, host_obj.register_job(payload))
                elif parsed.path == "/jobs/resume":
                    self._send(200, host_obj.resume_job(payload["job_id"], verify_checksums=bool(payload.get("verify_checksums", True))))
                elif parsed.path == "/jobs/retry":
                    self._send(200, host_obj.retry_job_items(payload["job_id"], shortcodes=payload.get("shortcodes")))
                elif parsed.path == "/jobs/pause":
                    self._send(200, host_obj.pause_job(payload["job_id"]))
                elif parsed.path == "/jobs/cancel":
                    self._send(200, host_obj.cancel_job(payload["job_id"]))
                elif parsed.path == "/reconcile/folder":
                    self._send(200, host_obj.reconcile_recovered_folder(
                        payload["folder_path"],
                        payload.get("account_id") or "Account_2",
                        archive_db_path=payload.get("archive_db_path"),
                    ))
                elif parsed.path == "/estimate":
                    self._send(200, host_obj.estimate_selection(payload))
                elif parsed.path == "/jobs/status":
                    host_obj.set_job_status(payload["job_id"], payload["status"])
                    self._send(200, {"ok": True})
                elif parsed.path == "/items/fail":
                    host_obj.mark_item_failed(payload["item_key"], payload.get("error") or "failed")
                    self._send(200, {"ok": True})
                elif parsed.path == "/zip":
                    res = host_obj.export_optional_zip(
                        zip_name=payload.get("zip_name") or "Kept_Export",
                        account_id=payload.get("account_id"),
                        batch_id=payload.get("batch_id"),
                        shortcodes=payload.get("shortcodes"),
                    )
                    self._send(200, res)
                elif parsed.path == "/commands/enqueue":
                    self._send(200, host_obj.enqueue_command(payload))
                elif parsed.path == "/commands/approve":
                    self._send(200, host_obj.approve_command(payload["command_id"]))
                elif parsed.path == "/commands/ack":
                    self._send(200, host_obj.ack_command(payload["command_id"], payload["status"], payload.get("detail") or ""))
                else:
                    self._send(404, {"error": "Not found"})
            except Exception as err:
                self._send(400, {"ok": False, "error": str(err)})

        def log_message(self, format: str, *args: Any) -> None:
            return

    return Handler


def main() -> None:
    port = int(os.environ.get("KEPT_HOST_PORT", "8765"))
    host_obj = KeptArchiveHost()
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), make_handler(host_obj))
    print(f"Kept Archive Host listening on http://127.0.0.1:{port} -> {host_obj.archive_root}")
    server.serve_forever()


if __name__ == "__main__":
    main()
