from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from typing import Any, Literal

import psycopg
from psycopg.rows import dict_row

from paper2jp_worker.models import GlossaryTerm, TranslationStyle

logger = logging.getLogger("paper2jp-worker")
JobType = Literal["full", "block"]


class JobCancelledError(RuntimeError):
    """Raised when the owning paper or job was deleted while processing."""


@dataclass
class ClaimedJob:
    job_id: str
    paper_id: str
    pdf_storage_key: str
    translation_style: TranslationStyle
    glossary: list[GlossaryTerm]
    job_type: JobType = "full"
    target_block_id: str | None = None
    custom_context: str | None = None
    ir_storage_key: str | None = None
    force_reparse: bool = False
    # True when the paper already has a completed full translation (a previous
    # 'ready' full job). Such papers must never have their readable IR replaced by
    # partial progressive flushes, and a failed retranslation falls back to 'ready'.
    has_completed_translation: bool = False


# SQL predicate (expects papers aliased/visible as `papers`) telling whether a paper
# has ever completed a full translation. Used to decide failure fallbacks.
_HAS_COMPLETED_SQL = """
EXISTS (
  SELECT 1 FROM translation_jobs done
  WHERE done.paper_id = papers.id
    AND done.job_type = 'full'
    AND done.status = 'ready'
)
"""


def recover_stuck_jobs(
    conn: psycopg.Connection[Any],
    *,
    lease_timeout_minutes: int = 10,
    max_attempts: int = 3,
) -> int:
    """Re-queue lease-expired jobs or fail poison-pill jobs exceeding max_attempts."""
    interval_expr = f"{max(1, int(lease_timeout_minutes))} minutes"
    with conn.cursor() as cur:
        # 1. Fail expired jobs that exhausted retry budget.
        cur.execute(
            """
            SELECT id, paper_id, job_type
            FROM translation_jobs
            WHERE status IN ('parsing', 'translating')
              AND locked_at < NOW() - %s::interval
              AND attempts >= %s
            """,
            (interval_expr, max(1, int(max_attempts))),
        )
        poison_rows = cur.fetchall()
        for job_id, paper_id, job_type in poison_rows:
            cur.execute(
                """
                UPDATE translation_jobs
                SET status = 'failed',
                    stage_message = '再試行上限に達したため停止',
                    error_message = '処理がタイムアウトまたは異常終了を繰り返しました',
                    locked_at = NULL,
                    completed_at = NOW()
                WHERE id = %s
                """,
                (job_id,),
            )
            if job_type != "block":
                cur.execute(
                    f"""
                    UPDATE papers
                    SET status = CASE
                          WHEN {_HAS_COMPLETED_SQL} THEN 'ready'
                          ELSE 'failed'
                        END,
                        error_message = CASE
                          WHEN {_HAS_COMPLETED_SQL} THEN NULL
                          ELSE '処理がタイムアウトまたは異常終了を繰り返しました'
                        END,
                        partial_ready = CASE
                          WHEN {_HAS_COMPLETED_SQL} THEN true
                          ELSE partial_ready
                        END,
                        updated_at = NOW()
                    WHERE id = %s
                    """,
                    (paper_id,),
                )

        # 2. Re-queue remaining expired jobs (full jobs only reset papers status).
        cur.execute(
            """
            UPDATE papers
            SET status = 'queued',
                updated_at = NOW()
            WHERE status IN ('parsing', 'translating')
              AND id IN (
                SELECT paper_id
                FROM translation_jobs
                WHERE status IN ('parsing', 'translating')
                  AND locked_at < NOW() - %s::interval
                  AND attempts < %s
                  AND job_type = 'full'
              )
            """,
            (interval_expr, max(1, int(max_attempts))),
        )
        cur.execute(
            """
            UPDATE translation_jobs
            SET status = 'queued',
                locked_at = NULL,
                stage_message = 'タイムアウト復旧によりキューへ戻しました'
            WHERE status IN ('parsing', 'translating')
              AND locked_at < NOW() - %s::interval
              AND attempts < %s
            """,
            (interval_expr, max(1, int(max_attempts))),
        )
        recovered = cur.rowcount
    conn.commit()
    return recovered + len(poison_rows)


def claim_next_job(conn: psycopg.Connection[Any]) -> ClaimedJob | None:
    """Atomically claim one queued job using FOR UPDATE SKIP LOCKED."""
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT j.id AS job_id,
                   j.paper_id,
                   j.job_type,
                   j.target_block_id,
                   j.custom_context,
                   j.force_reparse,
                   j.translation_style,
                   j.glossary_snapshot_json,
                   p.pdf_storage_key,
                   p.ir_storage_key,
                   EXISTS (
                     SELECT 1 FROM translation_jobs done
                     WHERE done.paper_id = j.paper_id
                       AND done.job_type = 'full'
                       AND done.status = 'ready'
                   ) AS has_completed
            FROM translation_jobs j
            JOIN papers p ON p.id = j.paper_id
            WHERE j.status = 'queued'
            ORDER BY j.created_at ASC
            FOR UPDATE OF j SKIP LOCKED
            LIMIT 1
            """
        )
        row = cur.fetchone()
        if not row:
            conn.commit()
            return None

        job_type: JobType = "block" if row["job_type"] == "block" else "full"
        force_reparse = bool(row["force_reparse"])
        ir_storage_key = str(row["ir_storage_key"]) if row["ir_storage_key"] else None

        if job_type == "block":
            cur.execute(
                """
                UPDATE translation_jobs
                SET status = 'translating',
                    attempts = attempts + 1,
                    locked_at = NOW(),
                    started_at = COALESCE(started_at, NOW()),
                    stage_message = '指定ブロックを再翻訳中...'
                WHERE id = %s
                """,
                (row["job_id"],),
            )
        else:
            skip_parse = bool(ir_storage_key) and not force_reparse
            next_status = "translating" if skip_parse else "parsing"
            next_msg = "解析済み構造を再利用して翻訳中..." if skip_parse else "PDF構造を解析中..."
            cur.execute(
                """
                UPDATE translation_jobs
                SET status = %s,
                    attempts = attempts + 1,
                    locked_at = NOW(),
                    started_at = COALESCE(started_at, NOW()),
                    stage_message = %s
                WHERE id = %s
                """,
                (next_status, next_msg, row["job_id"]),
            )
            cur.execute(
                """
                UPDATE papers
                SET status = %s,
                    error_message = NULL,
                    updated_at = NOW()
                WHERE id = %s
                """,
                (next_status, row["paper_id"]),
            )
    conn.commit()

    raw_glossary = row["glossary_snapshot_json"] or []
    glossary = [
        GlossaryTerm(source=str(g["source"]), target=str(g["target"]))
        for g in raw_glossary
        if isinstance(g, dict) and g.get("source") and g.get("target")
    ]
    style: TranslationStyle = "polite" if row["translation_style"] == "polite" else "plain"
    return ClaimedJob(
        job_id=str(row["job_id"]),
        paper_id=str(row["paper_id"]),
        pdf_storage_key=str(row["pdf_storage_key"]),
        translation_style=style,
        glossary=glossary,
        job_type=job_type,
        target_block_id=str(row["target_block_id"]) if row["target_block_id"] else None,
        custom_context=str(row["custom_context"]) if row["custom_context"] else None,
        ir_storage_key=ir_storage_key,
        force_reparse=force_reparse,
        has_completed_translation=bool(row["has_completed"]),
    )


def paper_exists(conn: psycopg.Connection[Any], paper_id: str) -> bool:
    with conn.cursor() as cur:
        cur.execute("SELECT 1 FROM papers WHERE id = %s", (paper_id,))
        found = cur.fetchone() is not None
    conn.commit()
    return found


def mark_partial_ready(
    conn: psycopg.Connection[Any],
    paper_id: str,
    ir_storage_key: str,
    page_count: int,
) -> bool:
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE papers
            SET ir_storage_key = %s,
                page_count = GREATEST(page_count, %s),
                partial_ready = true,
                updated_at = NOW()
            WHERE id = %s
            """,
            (ir_storage_key, page_count, paper_id),
        )
        updated = cur.rowcount > 0
    conn.commit()
    return updated


def update_job_progress(
    conn: psycopg.Connection[Any],
    job_id: str,
    paper_id: str,
    status: str,
    current: int,
    total: int,
    message: str,
    *,
    job_type: JobType = "full",
) -> None:
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE translation_jobs
            SET status = %s,
                progress_current = %s,
                progress_total = %s,
                stage_message = %s,
                locked_at = NOW()
            WHERE id = %s
            """,
            (status, current, total, message, job_id),
        )
        if cur.rowcount == 0:
            conn.commit()
            raise JobCancelledError(f"Job {job_id} no longer exists")
        if job_type != "block":
            cur.execute(
                """
                UPDATE papers
                SET status = %s,
                    updated_at = NOW()
                WHERE id = %s
                """,
                (status, paper_id),
            )
            if cur.rowcount == 0:
                conn.commit()
                raise JobCancelledError(f"Paper {paper_id} no longer exists")
    conn.commit()


def mark_job_completed(
    conn: psycopg.Connection[Any],
    job_id: str,
    paper_id: str,
    ir_storage_key: str,
    page_count: int,
    title: str | None = None,
    *,
    job_type: JobType = "full",
) -> None:
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE translation_jobs
            SET status = 'ready',
                progress_current = GREATEST(progress_total, 1),
                progress_total = GREATEST(progress_total, 1),
                stage_message = '翻訳完了',
                error_message = NULL,
                locked_at = NULL,
                completed_at = NOW()
            WHERE id = %s
            """,
            (job_id,),
        )
        if job_type == "block":
            cur.execute(
                """
                UPDATE papers
                SET updated_at = NOW()
                WHERE id = %s
                """,
                (paper_id,),
            )
        elif title and title.strip():
            cur.execute(
                """
                UPDATE papers
                SET status = 'ready',
                    partial_ready = true,
                    ir_storage_key = %s,
                    page_count = %s,
                    title = %s,
                    error_message = NULL,
                    updated_at = NOW()
                WHERE id = %s
                """,
                (ir_storage_key, page_count, title.strip()[:300], paper_id),
            )
        else:
            cur.execute(
                """
                UPDATE papers
                SET status = 'ready',
                    partial_ready = true,
                    ir_storage_key = %s,
                    page_count = %s,
                    error_message = NULL,
                    updated_at = NOW()
                WHERE id = %s
                """,
                (ir_storage_key, page_count, paper_id),
            )
    conn.commit()


def mark_job_failed(
    conn: psycopg.Connection[Any],
    job_id: str,
    paper_id: str,
    error_message: str,
    *,
    job_type: JobType = "full",
) -> None:
    truncated = error_message[:500]
    with conn.cursor() as cur:
        cur.execute(
            """
            UPDATE translation_jobs
            SET status = 'failed',
                stage_message = 'エラーにより停止',
                error_message = %s,
                locked_at = NULL,
                completed_at = NOW()
            WHERE id = %s
            """,
            (truncated, job_id),
        )
        if job_type != "block":
            # Keep previously completed papers readable if a full retranslation fails.
            # A first translation that failed midway is surfaced as 'failed' (partial IR
            # is kept on disk for retry) so it is never presented as a finished result.
            cur.execute(
                f"""
                UPDATE papers
                SET status = CASE
                      WHEN {_HAS_COMPLETED_SQL} THEN 'ready'
                      ELSE 'failed'
                    END,
                    error_message = CASE
                      WHEN {_HAS_COMPLETED_SQL} THEN NULL
                      ELSE %s
                    END,
                    partial_ready = CASE
                      WHEN {_HAS_COMPLETED_SQL} THEN true
                      ELSE partial_ready
                    END,
                    updated_at = NOW()
                WHERE id = %s
                """,
                (truncated, paper_id),
            )
    conn.commit()


class JobHeartbeat:
    """Periodically refreshes translation_jobs.locked_at on a separate short-lived connection."""

    def __init__(self, database_url: str, job_id: str, interval_sec: float = 30.0) -> None:
        self._database_url = database_url
        self._job_id = job_id
        self._interval_sec = interval_sec
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, daemon=True, name="job-heartbeat")
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=3.0)

    def _run(self) -> None:
        while not self._stop.wait(self._interval_sec):
            try:
                with psycopg.connect(self._database_url, connect_timeout=5) as hb_conn:
                    with hb_conn.cursor() as cur:
                        cur.execute(
                            """
                            UPDATE translation_jobs
                            SET locked_at = NOW()
                            WHERE id = %s AND status IN ('parsing', 'translating')
                            """,
                            (self._job_id,),
                        )
                    hb_conn.commit()
            except Exception as exc:
                logger.debug("Heartbeat update skipped for job=%s: %s", self._job_id, exc)
            # Avoid busy loop on edge configs
            if self._interval_sec <= 0:
                time.sleep(5.0)
