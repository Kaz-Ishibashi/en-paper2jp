from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

import psycopg
from psycopg.rows import dict_row

from paper2jp_worker.models import GlossaryTerm, TranslationStyle

JobType = Literal["full", "block"]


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


def recover_stuck_jobs(conn: psycopg.Connection[Any]) -> int:
    """Re-queue jobs left in parsing/translating if the worker crashed previously."""
    with conn.cursor() as cur:
        # Only reset papers.status for full-paper jobs; block retranslations leave papers ready.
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
                  AND job_type = 'full'
              )
            """
        )
        cur.execute(
            """
            UPDATE translation_jobs
            SET status = 'queued',
                locked_at = NULL,
                stage_message = '再起動によりキューへ復旧'
            WHERE status IN ('parsing', 'translating')
            """
        )
        count = cur.rowcount
    conn.commit()
    return count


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
                   j.translation_style,
                   j.glossary_snapshot_json,
                   p.pdf_storage_key,
                   p.ir_storage_key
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
            cur.execute(
                """
                UPDATE translation_jobs
                SET status = 'parsing',
                    attempts = attempts + 1,
                    locked_at = NOW(),
                    started_at = COALESCE(started_at, NOW()),
                    stage_message = 'PDF構造を解析中...'
                WHERE id = %s
                """,
                (row["job_id"],),
            )
            cur.execute(
                """
                UPDATE papers
                SET status = 'parsing',
                    error_message = NULL,
                    updated_at = NOW()
                WHERE id = %s
                """,
                (row["paper_id"],),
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
        ir_storage_key=str(row["ir_storage_key"]) if row["ir_storage_key"] else None,
    )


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
    truncated = error_message[:1500]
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
            cur.execute(
                """
                UPDATE papers
                SET status = 'failed',
                    error_message = %s,
                    updated_at = NOW()
                WHERE id = %s
                """,
                (truncated, paper_id),
            )
    conn.commit()
