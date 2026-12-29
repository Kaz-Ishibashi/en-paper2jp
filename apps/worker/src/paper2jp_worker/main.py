from __future__ import annotations

import argparse
import json
import logging
import signal
import time
from pathlib import Path
from typing import Any

import psycopg

from paper2jp_worker.config import WorkerSettings
from paper2jp_worker.db import (
    ClaimedJob,
    claim_next_job,
    mark_job_completed,
    mark_job_failed,
    recover_stuck_jobs,
    update_job_progress,
)
from paper2jp_worker.pipeline.runner import build_parser, build_translator, run_paper_pipeline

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


def process_job(
    conn: psycopg.Connection[Any],
    job: ClaimedJob,
    settings: WorkerSettings,
    parser: Any,
    translator: Any,
) -> None:
    logger.info("Processing job=%s paper=%s", job.job_id, job.paper_id)
    pdf_path = _resolve_safe(settings.storage_dir, job.pdf_storage_key)
    asset_dir = _resolve_safe(settings.storage_dir, f"papers/{job.paper_id}/assets")
    ir_key = f"papers/{job.paper_id}/document.ir.json"
    ir_path = _resolve_safe(settings.storage_dir, ir_key)

    def on_progress(status: str, current: int, total: int, message: str) -> None:
        update_job_progress(conn, job.job_id, job.paper_id, status, current, total, message)

    try:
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
            max_chunk_words=settings.max_chunk_words,
            max_chunk_sentences=settings.max_chunk_sentences,
            progress_cb=on_progress,
        )
        ir_path.parent.mkdir(parents=True, exist_ok=True)
        ir_path.write_text(
            json.dumps(doc_ir.model_dump(mode="json"), ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        mark_job_completed(
            conn,
            job.job_id,
            job.paper_id,
            ir_key,
            doc_ir.metadata.page_count,
            title=None,
        )
        logger.info("Completed job=%s paper=%s", job.job_id, job.paper_id)
    except Exception as exc:
        logger.exception("Failed job=%s paper=%s", job.job_id, job.paper_id)
        mark_job_failed(conn, job.job_id, job.paper_id, str(exc))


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
        "Starting worker (parser=%s, translator=%s, model=%s)",
        settings.parser_backend,
        settings.translator_backend,
        settings.plamo_model,
    )
    pdf_parser = build_parser(settings)
    translator = build_translator(settings)

    with psycopg.connect(settings.database_url) as conn:
        recovered = recover_stuck_jobs(conn)
        if recovered:
            logger.info("Recovered %d stuck job(s) back to queue.", recovered)

        while not _stop_requested:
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


if __name__ == "__main__":
    main()
