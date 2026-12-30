from __future__ import annotations

import argparse
import json
import logging
import signal
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

import psycopg

from paper2jp_worker.config import WorkerSettings
from paper2jp_worker.db import (
    ClaimedJob,
    JobCancelledError,
    JobHeartbeat,
    build_paper_search_text,
    claim_next_job,
    clear_translation_memory,
    load_translation_memory,
    mark_job_completed,
    mark_job_failed,
    mark_partial_ready,
    paper_exists,
    recover_stuck_jobs,
    save_translation_memory_batch,
    update_job_progress,
)
from paper2jp_worker.models import DocumentIR
from paper2jp_worker.pipeline.runner import (
    build_parser,
    build_translator,
    retranslate_single_block,
    run_paper_pipeline,
    translate_document_ir,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("paper2jp-worker")

_stop_requested = False


def _handle_signal(signum: int, _frame: Any) -> None:
    global _stop_requested
    logger.info("Received signal %s, stopping after current job...", signum)
    _stop_requested = True


def _resolve_safe(root: Path, key: str) -> Path:
    root_resolved = root.resolve()
    normalized = key.replace("\\", "/").lstrip("/")
    target = (root_resolved / normalized).resolve()
    if target != root_resolved and root_resolved not in target.parents:
        raise ValueError(f"Path traversal blocked for key: {key}")
    return target


def _write_ir_atomic(ir_path: Path, doc_ir: DocumentIR) -> None:
    ir_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(doc_ir.model_dump(mode="json"), ensure_ascii=False, indent=2)
    with tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        dir=ir_path.parent,
        prefix=".ir-",
        suffix=".tmp",
        delete=False,
    ) as tmp:
        tmp.write(payload)
        tmp_path = Path(tmp.name)
    tmp_path.replace(ir_path)


def _sanitize_error_for_db(exc: Exception) -> str:
    msg = str(exc).lower()
    if "truncated" in msg:
        return "翻訳モデル出力が上限長で打ち切られました。再試行してください。"
    if "empty translation" in msg:
        return "翻訳モデルから空の応答が返されました。再試行してください。"
    if "non-retryable" in msg or "400" in msg:
        return "翻訳サーバーへのリクエストが拒否されました（設定または入力長を確認してください）。"
    if "vllm" in msg or "llama.cpp" in msg or "connection" in msg or "timeout" in msg:
        return "翻訳サーバーとの通信に失敗しました。サーバー状態を確認の上、再試行してください。"
    if isinstance(exc, FileNotFoundError):
        return "入力ファイルまたは解析済みデータが見つかりませんでした。"
    if isinstance(exc, ValueError):
        return str(exc)[:300]
    return "処理中にエラーが発生しました。管理ログを確認してください。"


def _connect_db(database_url: str) -> psycopg.Connection[Any]:
    return psycopg.connect(
        database_url,
        connect_timeout=10,
        keepalives=1,
        keepalives_idle=30,
        keepalives_interval=10,
        keepalives_count=5,
    )


def process_job(
    conn: psycopg.Connection[Any],
    job: ClaimedJob,
    settings: WorkerSettings,
    parser: Any,
    translator: Any,
) -> None:
    logger.info(
        "Processing job=%s type=%s paper=%s target_block=%s force_reparse=%s",
        job.job_id,
        job.job_type,
        job.paper_id,
        job.target_block_id,
        job.force_reparse,
    )
    pdf_path = _resolve_safe(settings.storage_dir, job.pdf_storage_key)
    asset_dir = _resolve_safe(settings.storage_dir, f"papers/{job.paper_id}/assets")
    ir_key = job.ir_storage_key or f"papers/{job.paper_id}/document.ir.json"
    ir_path = _resolve_safe(settings.storage_dir, ir_key)
    db_lock = threading.Lock()
    heartbeat = JobHeartbeat(settings.database_url, job.job_id, interval_sec=30.0)
    heartbeat.start()

    def on_progress(status: str, current: int, total: int, message: str) -> None:
        with db_lock:
            update_job_progress(
                conn,
                job.job_id,
                job.paper_id,
                status,
                current,
                total,
                message,
                job_type=job.job_type,
            )

    def on_partial_ir(partial_doc: DocumentIR) -> None:
        with db_lock:
            if not paper_exists(conn, job.paper_id):
                raise JobCancelledError(f"Paper {job.paper_id} deleted during translation")
            _write_ir_atomic(ir_path, partial_doc)
            mark_partial_ready(
                conn,
                job.paper_id,
                ir_key,
                partial_doc.metadata.page_count,
                search_text=build_paper_search_text(partial_doc),
            )

    def on_tm_save(entries: list[tuple[str, str, str, str]]) -> None:
        if conn is None or translator is None:
            return
        with db_lock:
            save_translation_memory_batch(
                conn,
                job.paper_id,
                job.translation_style,
                translator.model_name,
                entries,
            )

    # Progressive flushes overwrite the readable IR in place. Only allow them while the
    # paper has never completed a translation; otherwise a retranslation would replace
    # the user's finished result with half-empty blocks (and keep it on failure).
    partial_cb = None if job.has_completed_translation else on_partial_ir

    try:
        if job.job_type == "block" and job.target_block_id:
            if not ir_path.exists():
                raise FileNotFoundError(
                    f"Existing Document IR not found for block retranslation: {ir_key}"
                )
            existing_ir = DocumentIR.model_validate_json(ir_path.read_text(encoding="utf-8"))
            doc_ir = retranslate_single_block(
                doc_ir=existing_ir,
                target_block_id=job.target_block_id,
                translator=translator,
                translation_style=job.translation_style,
                glossary=job.glossary,
                custom_context=job.custom_context,
                history_window_size=settings.history_window_size,
                progress_cb=on_progress,
            )
            with db_lock:
                if not paper_exists(conn, job.paper_id):
                    raise JobCancelledError(f"Paper {job.paper_id} deleted during block job")
                _write_ir_atomic(ir_path, doc_ir)
                mark_job_completed(
                    conn,
                    job.job_id,
                    job.paper_id,
                    ir_key,
                    doc_ir.metadata.page_count,
                    title=None,
                    job_type="block",
                    search_text=build_paper_search_text(doc_ir),
                )
            logger.info(
                "Completed block retranslation job=%s paper=%s block=%s",
                job.job_id,
                job.paper_id,
                job.target_block_id,
            )
            return

        # Clear TM on force_reparse so stale block IDs/text are never reused.
        initial_tm: dict[tuple[str, str], str] = {}
        tm_save_cb = None
        if conn is not None and translator is not None:
            if job.force_reparse:
                with db_lock:
                    clear_translation_memory(conn, job.paper_id)
            else:
                with db_lock:
                    initial_tm = load_translation_memory(
                        conn,
                        job.paper_id,
                        job.translation_style,
                        translator.model_name,
                    )
            tm_save_cb = on_tm_save

        # Reuse existing IR only when explicitly linked in DB, not force_reparse, and valid JSON.
        existing_ir: DocumentIR | None = None
        if job.ir_storage_key and not job.force_reparse and ir_path.exists():
            try:
                existing_ir = DocumentIR.model_validate_json(ir_path.read_text(encoding="utf-8"))
            except Exception as parse_exc:
                logger.warning(
                    "Existing IR invalid for paper=%s; falling back to full parse: %s",
                    job.paper_id,
                    parse_exc,
                )
                existing_ir = None

        if existing_ir is not None:
            doc_ir = translate_document_ir(
                doc_ir=existing_ir,
                translator=translator,
                translation_style=job.translation_style,
                glossary=job.glossary,
                history_window_size=settings.history_window_size,
                translation_concurrency=settings.translation_concurrency,
                batch_max_items=settings.translation_batch_max_items,
                batch_max_chars=settings.translation_batch_max_chars,
                progress_throttle_sec=settings.progress_throttle_sec,
                progress_cb=on_progress,
                partial_ir_cb=partial_cb,
                translation_memory=initial_tm,
                tm_save_cb=tm_save_cb,
            )
        else:
            doc_ir = run_paper_pipeline(
                paper_id=job.paper_id,
                pdf_path=pdf_path,
                asset_output_dir=asset_dir,
                parser=parser,
                translator=translator,
                translation_style=job.translation_style,
                glossary=job.glossary,
                history_window_size=settings.history_window_size,
                translation_concurrency=settings.translation_concurrency,
                batch_max_items=settings.translation_batch_max_items,
                batch_max_chars=settings.translation_batch_max_chars,
                max_chunk_words=settings.max_chunk_words,
                max_chunk_sentences=settings.max_chunk_sentences,
                progress_throttle_sec=settings.progress_throttle_sec,
                progress_cb=on_progress,
                partial_ir_cb=partial_cb,
                translation_memory=initial_tm,
                tm_save_cb=tm_save_cb,
            )

        with db_lock:
            if not paper_exists(conn, job.paper_id):
                raise JobCancelledError(f"Paper {job.paper_id} deleted before completion")
            _write_ir_atomic(ir_path, doc_ir)
            mark_job_completed(
                conn,
                job.job_id,
                job.paper_id,
                ir_key,
                doc_ir.metadata.page_count,
                title=None,
                job_type="full",
                search_text=build_paper_search_text(doc_ir),
            )
        logger.info("Completed job=%s paper=%s", job.job_id, job.paper_id)
    except JobCancelledError:
        logger.info("Aborted cancelled job=%s paper=%s (paper deleted)", job.job_id, job.paper_id)
    except Exception as exc:
        logger.exception("Failed job=%s paper=%s", job.job_id, job.paper_id)
        safe_msg = _sanitize_error_for_db(exc)
        try:
            with db_lock:
                conn.rollback()
                mark_job_failed(conn, job.job_id, job.paper_id, safe_msg, job_type=job.job_type)
        except psycopg.Error:
            logger.exception("Failed to record job failure on primary DB connection; retrying.")
            with _connect_db(settings.database_url) as fallback_conn:
                mark_job_failed(
                    fallback_conn, job.job_id, job.paper_id, safe_msg, job_type=job.job_type
                )
    finally:
        heartbeat.stop()


def main() -> None:
    parser_cli = argparse.ArgumentParser(description="en-paper2jp Python AI worker")
    parser_cli.add_argument(
        "--once",
        action="store_true",
        help="Process at most one queued job and exit.",
    )
    args = parser_cli.parse_args()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    settings = WorkerSettings()
    logger.info(
        "Starting worker (parser=%s, table_mode=%s, translator=%s, model=%s, concurrency=%d)",
        settings.parser_backend,
        settings.docling_table_mode,
        settings.translator_backend,
        settings.plamo_model,
        settings.translation_concurrency,
    )
    pdf_parser = build_parser(settings)
    translator = build_translator(settings)

    conn: psycopg.Connection[Any] | None = None
    last_recover = 0.0
    try:
        while not _stop_requested:
            try:
                if conn is None or conn.closed:
                    conn = _connect_db(settings.database_url)
                    last_recover = 0.0

                now = time.monotonic()
                if now - last_recover >= 60.0:
                    recovered = recover_stuck_jobs(
                        conn,
                        lease_timeout_minutes=settings.job_lease_timeout_minutes,
                        max_attempts=settings.max_job_attempts,
                    )
                    if recovered:
                        logger.info("Recovered/failed %d lease-expired job(s).", recovered)
                    last_recover = now

                job = claim_next_job(conn)
                if job is None:
                    if args.once:
                        logger.info("--once specified and no jobs queued; exiting.")
                        break
                    time.sleep(settings.worker_poll_interval_sec)
                    continue

                process_job(conn, job, settings, pdf_parser, translator)
                if args.once:
                    break
            except psycopg.OperationalError as db_exc:
                logger.warning("Database connection error: %s. Reconnecting...", db_exc)
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
                    conn = None
                if args.once:
                    raise
                time.sleep(min(10.0, max(2.0, settings.worker_poll_interval_sec)))
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


if __name__ == "__main__":
    main()
