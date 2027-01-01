from __future__ import annotations

import hashlib
import logging
import re
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from paper2jp_worker.config import WorkerSettings
from paper2jp_worker.models import (
    DocumentAsset,
    DocumentBlock,
    DocumentIR,
    DocumentMetadata,
    DocumentSection,
    GlossaryTerm,
    TranslationStyle,
)
from paper2jp_worker.parser import PdfParser
from paper2jp_worker.parser.docling_parser import DoclingPdfParser
from paper2jp_worker.parser.lightweight_parser import LightweightPdfParser
from paper2jp_worker.pipeline.chunker import chunk_long_blocks
from paper2jp_worker.pipeline.math_protector import (
    is_numeric_only_cell,
    protect_math,
    restore_math,
)
from paper2jp_worker.pipeline.reference_detector import detect_sections_and_references
from paper2jp_worker.pipeline.reference_linker import link_asset_references
from paper2jp_worker.translator import Translator
from paper2jp_worker.translator.llamacpp_plamo import LlamaCppPlamoTranslator
from paper2jp_worker.translator.mock_translator import MockTranslator
from paper2jp_worker.translator.pfml3 import filter_relevant_glossary
from paper2jp_worker.translator.vllm_plamo import VllmPlamoTranslator

logger = logging.getLogger("paper2jp-worker")
ProgressCallback = Callable[[str, int, int, str], None]
PartialIrCallback = Callable[[DocumentIR], None]
TmSaveCallback = Callable[[list[tuple[str, str, str, str]]], None]

SEG_TAG_RE = re.compile(r'<div\s+data-seg="(\d+)">([\s\S]*?)</div>')
SEG_FULLMATCH_RE = re.compile(r'^\s*(?:<div\s+data-seg="\d+">[\s\S]*?</div>\s*)+$')
SHORT_BATCH_MAX_ITEM_LEN = 280


def compute_unit_hash(prefix: str, text: str) -> str:
    """Stable SHA-256 key for a translation unit (block or deduplicated unique text)."""
    return hashlib.sha256(f"{prefix}:{text.strip()}".encode("utf-8")).hexdigest()


def compute_relevant_glossary_hash(text: str, glossary: list[GlossaryTerm]) -> str:
    """SHA-256 digest of only the glossary terms matching `text`, for targeted TM invalidation."""
    matched = filter_relevant_glossary(text, glossary)
    if not matched:
        return "none"
    canonical = "\n".join(sorted(f"{g.source}\t{g.target}" for g in matched))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def build_parser(settings: WorkerSettings) -> PdfParser:
    if settings.parser_backend == "docling":
        return DoclingPdfParser(
            device=settings.docling_device,
            do_ocr=settings.docling_do_ocr,
            auto_ocr=settings.docling_auto_ocr,
            formula_enrichment=settings.docling_formula_enrichment,
            images_scale=settings.docling_images_scale,
            table_mode=settings.docling_table_mode,
            pdf_backend=settings.docling_pdf_backend,
            layout_batch_size=settings.docling_layout_batch_size,
            table_batch_size=settings.docling_table_batch_size,
            ocr_batch_size=settings.docling_ocr_batch_size,
            num_threads=settings.docling_num_threads,
            max_pages=settings.docling_max_pages,
            timeout_sec=settings.docling_timeout_sec,
        )
    return LightweightPdfParser()


def build_translator(settings: WorkerSettings) -> Translator:
    if settings.translator_backend == "vllm_plamo":
        return VllmPlamoTranslator(
            base_url=settings.vllm_base_url,
            model_name=settings.plamo_model,
            api_key=settings.vllm_api_key,
            max_tokens=settings.plamo_max_tokens,
            max_prompt_chars=settings.plamo_max_prompt_chars,
        )
    if settings.translator_backend == "llamacpp_plamo":
        return LlamaCppPlamoTranslator(
            base_url=settings.llamacpp_base_url,
            max_tokens=settings.plamo_max_tokens,
            max_prompt_chars=settings.plamo_max_prompt_chars,
        )
    return MockTranslator()


def pack_short_batch(protected_items: list[str]) -> str:
    """Wrap multiple protected short strings in indexed HTML divs for one-shot translation."""
    return "\n".join(f'<div data-seg="{i}">{text}</div>' for i, text in enumerate(protected_items))


def parse_short_batch_output(translated: str, expected_count: int) -> list[str] | None:
    """Strictly parse a batched HTML translation response; return None on any mismatch."""
    if not translated or not SEG_FULLMATCH_RE.match(translated):
        return None
    matches = list(SEG_TAG_RE.finditer(translated))
    if len(matches) != expected_count:
        return None
    results: list[str] = []
    for expected_idx, match in enumerate(matches):
        if int(match.group(1)) != expected_idx:
            return None
        inner = match.group(2).strip()
        if _has_unsafe_seg_marker(inner):
            return None
        results.append(inner)
    return results


UNSAFE_SEG_MARKER_RE = re.compile(r"<div\s+data-seg=|</div\s*>", re.IGNORECASE)


def _has_unsafe_seg_marker(text: str) -> bool:
    return bool(UNSAFE_SEG_MARKER_RE.search(text))


def _group_short_items(
    items: list[tuple[tuple[str, TranslationStyle], str, str]],
    max_items: int,
    max_chars: int,
) -> list[list[tuple[tuple[str, TranslationStyle], str, str]]]:
    """Group short, delimiter-safe items into batches capped by count and character budget."""
    safe_max_items = max(1, max_items)
    safe_max_chars = max(1, max_chars)
    groups: list[list[tuple[tuple[str, TranslationStyle], str, str]]] = []
    current: list[tuple[tuple[str, TranslationStyle], str, str]] = []
    current_chars = 0

    for entry in items:
        _key, src, _ctx = entry
        if len(src) > SHORT_BATCH_MAX_ITEM_LEN or _has_unsafe_seg_marker(src):
            if current:
                groups.append(current)
                current = []
                current_chars = 0
            groups.append([entry])
            continue
        if current and (
            len(current) >= safe_max_items or current_chars + len(src) > safe_max_chars
        ):
            groups.append(current)
            current = []
            current_chars = 0
        current.append(entry)
        current_chars += len(src)

    if current:
        groups.append(current)
    return groups


def _translate_with_math(
    translator: Translator,
    text: str,
    *,
    style: TranslationStyle,
    context: str | None,
    history: list[tuple[str, str]] | None,
    glossary: list[GlossaryTerm],
    abort_event: threading.Event | None = None,
) -> str:
    if abort_event and abort_event.is_set():
        raise RuntimeError("Translation aborted due to sibling task failure")
    if not text.strip():
        return ""
    protected, tokens = protect_math(text)
    translated = translator.translate(
        protected,
        style=style,
        context=context,
        history=history,
        glossary=glossary,
    )
    return restore_math(translated, tokens)


def _translate_short_batch(
    translator: Translator,
    items: list[tuple[tuple[str, TranslationStyle], str, str]],
    *,
    style: TranslationStyle,
    context: str | None,
    glossary: list[GlossaryTerm],
    abort_event: threading.Event | None = None,
) -> tuple[list[str], int]:
    """Translate short independent items in one batched call with strict per-item fallback.

    Returns (translations_in_order, actual_translator_calls).
    """
    if abort_event and abort_event.is_set():
        raise RuntimeError("Translation aborted due to sibling task failure")
    if not items:
        return [], 0
    if len(items) == 1:
        _key, src, item_ctx = items[0]
        ja = _translate_with_math(
            translator,
            src,
            style=style,
            context=item_ctx or context,
            history=None,
            glossary=glossary,
            abort_event=abort_event,
        )
        return [ja], 1

    protected_list: list[str] = []
    tokens_list: list[dict[str, str]] = []
    for _key, src, _ctx in items:
        prot, tok = protect_math(src)
        protected_list.append(prot)
        tokens_list.append(tok)

    packed = pack_short_batch(protected_list)
    translated = translator.translate(
        packed,
        style=style,
        context=context,
        history=None,
        glossary=glossary,
    )
    parsed = parse_short_batch_output(translated, len(items))
    if parsed is not None and all(
        (not items[i][1].strip()) or bool(parsed[i]) for i in range(len(items))
    ):
        restored = [restore_math(parsed[i], tokens_list[i]) for i in range(len(items))]
        return restored, 1

    logger.debug(
        "Short-batch tag validation failed for %d item(s); falling back to per-item translation.",
        len(items),
    )
    results: list[str] = []
    calls = 0
    for _key, src, item_ctx in items:
        if abort_event and abort_event.is_set():
            raise RuntimeError("Translation aborted due to sibling task failure")
        ja = _translate_with_math(
            translator,
            src,
            style=style,
            context=item_ctx or context,
            history=None,
            glossary=glossary,
            abort_event=abort_event,
        )
        results.append(ja)
        calls += 1
    return results, calls


def _run_batch_fail_fast(
    tasks: list[tuple[str, Callable[[threading.Event], None]]],
    max_workers: int,
) -> None:
    """Run independent callables concurrently and cancel remaining futures on first error."""
    if not tasks:
        return
    if max_workers <= 1 or len(tasks) == 1:
        ev = threading.Event()
        for _name, fn in tasks:
            fn(ev)
        return

    abort_event = threading.Event()
    executor = ThreadPoolExecutor(max_workers=max_workers)
    futures = [executor.submit(fn, abort_event) for _name, fn in tasks]
    try:
        for fut in as_completed(futures):
            exc = fut.exception()
            if exc is not None:
                abort_event.set()
                raise exc
    finally:
        # Cancel queued tasks and *join* in-flight ones. Running siblings observe
        # abort_event before their next translation call, so this is bounded by one
        # request timeout, and guarantees no leaked thread writes a partial IR or
        # progress row after the caller has recorded the failure.
        abort_event.set()
        executor.shutdown(wait=True, cancel_futures=True)


def _translate_structured_content(
    *,
    paper_id: str,
    title_en: str,
    abstract_en: str,
    page_count: int,
    parser_backend: str,
    sections: list[DocumentSection],
    blocks: list[DocumentBlock],
    assets: list[DocumentAsset],
    translator: Translator,
    translation_style: TranslationStyle,
    glossary: list[GlossaryTerm],
    history_window_size: int = 4,
    translation_concurrency: int = 4,
    batch_max_items: int = 12,
    batch_max_chars: int = 1400,
    progress_throttle_sec: float = 1.5,
    parse_sec: float = 0.0,
    postprocess_sec: float = 0.0,
    t_start: float | None = None,
    progress_cb: ProgressCallback | None = None,
    partial_ir_cb: PartialIrCallback | None = None,
    translation_memory: dict[tuple[str, str], str] | None = None,
    tm_save_cb: TmSaveCallback | None = None,
) -> DocumentIR:
    lock = threading.Lock()
    last_report_at = 0.0
    last_stage = ""
    tm_map: dict[tuple[str, str], str] = translation_memory or {}
    tm_buffer: list[tuple[str, str, str, str]] = []
    tm_hits = 0

    def queue_tm_entry(prefix: str, src: str, tgt: str) -> None:
        if not tm_save_cb or not src.strip() or not tgt.strip():
            return
        u_hash = compute_unit_hash(prefix, src)
        g_hash = compute_relevant_glossary_hash(src, glossary)
        batch_to_flush: list[tuple[str, str, str, str]] | None = None
        with lock:
            tm_buffer.append((u_hash, g_hash, src.strip(), tgt))
            if len(tm_buffer) >= 8:
                batch_to_flush = list(tm_buffer)
                tm_buffer.clear()
        if batch_to_flush:
            tm_save_cb(batch_to_flush)

    def flush_tm() -> None:
        if not tm_save_cb:
            return
        batch_to_flush: list[tuple[str, str, str, str]] | None = None
        with lock:
            if tm_buffer:
                batch_to_flush = list(tm_buffer)
                tm_buffer.clear()
        if batch_to_flush:
            tm_save_cb(batch_to_flush)

    def lookup_tm(prefix: str, src: str) -> str | None:
        if not tm_map or not src.strip():
            return None
        u_hash = compute_unit_hash(prefix, src)
        g_hash = compute_relevant_glossary_hash(src, glossary)
        return tm_map.get((u_hash, g_hash))

    def report(
        status: str,
        current: int,
        total: int,
        message: str,
        *,
        force: bool = False,
    ) -> None:
        nonlocal last_report_at, last_stage
        if not progress_cb:
            return
        now = time.monotonic()
        should_emit = False
        with lock:
            if (
                force
                or status != last_stage
                or current >= total
                or (now - last_report_at) >= progress_throttle_sec
            ):
                last_report_at = now
                last_stage = status
                should_emit = True
        if should_emit:
            progress_cb(status, current, total, message)

    start_time = t_start if t_start is not None else time.perf_counter()
    section_titles: dict[str, str] = {s.id: s.title_en for s in sections}
    base_context = f"論文タイトル: {title_en}"
    if abstract_en.strip():
        base_context += f"\n要旨: {abstract_en[:500]}"

    # Mutable snapshots protected by `lock` for progressive IR flushes.
    exact_cache: dict[tuple[str, TranslationStyle], str] = {}
    block_translations: dict[str, str] = {b.id: b.target_ja for b in blocks if b.skip_translation}
    section_ja_by_id: dict[str, str] = {}
    translation_calls = 0
    cache_hits = 0
    total_source_chars = 0
    skipped_blocks = sum(1 for b in blocks if b.skip_translation)

    def record_call(text: str) -> None:
        nonlocal translation_calls, total_source_chars
        with lock:
            translation_calls += 1
            total_source_chars += len(text)

    def lookup_cached(text: str) -> str:
        nonlocal cache_hits
        stripped = text.strip()
        if not stripped:
            return ""
        key = (stripped, translation_style)
        with lock:
            if key in exact_cache:
                cache_hits += 1
                return exact_cache[key]
        return ""

    def build_current_ir() -> DocumentIR:
        with lock:
            cur_title_ja = exact_cache.get((title_en.strip(), translation_style), "")
            cur_abs_ja = exact_cache.get((abstract_en.strip(), translation_style), "")
            cur_blocks = [
                b
                if b.skip_translation
                else b.model_copy(update={"target_ja": block_translations.get(b.id, "")})
                for b in blocks
            ]
            cur_sections = [
                s.model_copy(
                    update={"title_ja": section_ja_by_id.get(s.id, s.title_ja or s.title_en)}
                )
                for s in sections
            ]
            cur_assets: list[DocumentAsset] = []
            for a in assets:
                cap_ja = (
                    exact_cache.get((a.caption_en.strip(), translation_style), "")
                    if a.caption_en.strip()
                    else ""
                )
                h_ja: list[str] = []
                r_ja: list[list[str]] = []
                if a.kind == "table":
                    for h in a.table_headers_en:
                        h_ja.append(
                            h
                            if is_numeric_only_cell(h)
                            else exact_cache.get((h.strip(), translation_style), "")
                        )
                    for row in a.table_rows_en:
                        r_ja.append(
                            [
                                cell
                                if is_numeric_only_cell(cell)
                                else exact_cache.get((cell.strip(), translation_style), "")
                                for cell in row
                            ]
                        )
                cur_assets.append(
                    a.model_copy(
                        update={
                            "caption_ja": cap_ja,
                            "table_headers_ja": h_ja,
                            "table_rows_ja": r_ja,
                        }
                    )
                )

        return DocumentIR(
            schema_version="1.0",
            paper_id=paper_id,
            metadata=DocumentMetadata(
                title_en=title_en,
                title_ja=cur_title_ja,
                abstract_en=abstract_en,
                abstract_ja=cur_abs_ja,
                page_count=page_count,
                parser_backend=parser_backend,
                translator_backend=translator.backend_name,
                translation_model=translator.model_name,
                translation_style=translation_style,
            ),
            sections=cur_sections,
            blocks=cur_blocks,
            assets=cur_assets,
        )

    # Identify the first non-reference section for progressive first-content-fast translation.
    first_section_id: str | None = None
    for sec in sections:
        if not sec.is_references:
            has_body = any(
                b.section_id == sec.id
                and not b.skip_translation
                and b.kind in {"paragraph", "list_item"}
                for b in blocks
            )
            if has_body:
                first_section_id = sec.id
                break

    # Partition unique items:
    # - Stage 1 (opening): title, abstract, and first section heading for ultra-fast TTFR.
    # - Stage 2 (overlapped pool): first section body, other sections, batched
    #   headings/tables, captions, and list items.
    opening_unique: dict[tuple[str, TranslationStyle], tuple[str, str]] = {}
    remaining_headings_unique: dict[tuple[str, TranslationStyle], tuple[str, str]] = {}
    caption_unique: dict[tuple[str, TranslationStyle], tuple[str, str]] = {}
    table_header_unique: dict[tuple[str, TranslationStyle], tuple[str, str]] = {}
    table_cell_unique: dict[tuple[str, TranslationStyle], tuple[str, str]] = {}
    seen_unique: set[tuple[str, TranslationStyle]] = set()
    preseeded_unique_hits = 0

    def queue_unique(
        bucket: dict[tuple[str, TranslationStyle], tuple[str, str]],
        text: str,
        ctx: str,
    ) -> None:
        nonlocal preseeded_unique_hits, tm_hits
        stripped = text.strip()
        if not stripped:
            return
        key = (stripped, translation_style)
        if key not in seen_unique:
            seen_unique.add(key)
            cached = lookup_tm("u", stripped)
            if cached is not None:
                exact_cache[key] = cached
                preseeded_unique_hits += 1
                tm_hits += 1
            else:
                bucket[key] = (stripped, ctx)

    if title_en.strip():
        queue_unique(opening_unique, title_en, "学術論文のタイトル")
    if abstract_en.strip():
        queue_unique(
            opening_unique,
            abstract_en,
            f"論文タイトル: {title_en} / 要旨(Abstract)",
        )
    if first_section_id:
        for b in blocks:
            if not b.skip_translation and b.kind == "heading" and b.section_id == first_section_id:
                queue_unique(opening_unique, b.source_en, base_context)
    for b in blocks:
        if not b.skip_translation and b.kind == "heading":
            queue_unique(remaining_headings_unique, b.source_en, base_context)
    for a in assets:
        if a.caption_en.strip():
            queue_unique(caption_unique, a.caption_en, f"{base_context}\n{a.label} のキャプション")
        if a.kind == "table":
            for h in a.table_headers_en:
                if not is_numeric_only_cell(h):
                    queue_unique(table_header_unique, h, f"{base_context}\n{a.label} の表見出し")
            for row in a.table_rows_en:
                for cell in row:
                    if not is_numeric_only_cell(cell):
                        queue_unique(table_cell_unique, cell, f"{base_context}\n{a.label} の表セル")

    heading_blocks = [b for b in blocks if not b.skip_translation and b.kind == "heading"]
    non_heading_body = [b for b in blocks if not b.skip_translation and b.kind != "heading"]
    unique_total = len(seen_unique)
    total_units = max(1, unique_total + len(non_heading_body))
    completed = preseeded_unique_hits
    max_workers = max(1, translation_concurrency)
    t_translate_start = time.perf_counter()

    def bump_progress(
        msg: str,
        *,
        delta: int = 1,
        include_count: bool = False,
        force: bool = False,
    ) -> None:
        nonlocal completed
        with lock:
            completed += delta
            cur = completed
        formatted = f"{msg} ({cur}/{total_units})" if include_count else msg
        report("translating", cur, total_units, formatted, force=force)

    def sync_headings_from_cache() -> None:
        with lock:
            for b in heading_blocks:
                key = (b.source_en.strip(), translation_style)
                if key in exact_cache:
                    ja = exact_cache[key]
                    block_translations[b.id] = ja
                    if b.section_id:
                        section_ja_by_id[b.section_id] = ja

    def make_unique_task(
        key: tuple[str, TranslationStyle],
        src: str,
        ctx: str,
        label: str,
    ) -> Callable[[threading.Event], None]:
        def _run(abort_ev: threading.Event) -> None:
            ja = _translate_with_math(
                translator,
                src,
                style=translation_style,
                context=ctx,
                history=None,
                glossary=glossary,
                abort_event=abort_ev,
            )
            with lock:
                exact_cache[key] = ja
            record_call(src)
            if abort_ev.is_set():
                return
            queue_tm_entry("u", src, ja)
            bump_progress(label)

        return _run

    def make_batch_task(
        batch_items: list[tuple[tuple[str, TranslationStyle], str, str]],
        batch_context: str,
        label: str,
        *,
        update_headings: bool = False,
    ) -> Callable[[threading.Event], None]:
        def _run(abort_ev: threading.Event) -> None:
            nonlocal translation_calls, total_source_chars
            translations, actual_calls = _translate_short_batch(
                translator,
                batch_items,
                style=translation_style,
                context=batch_context,
                glossary=glossary,
                abort_event=abort_ev,
            )
            with lock:
                for (key, _src, _ctx), ja in zip(batch_items, translations, strict=True):
                    exact_cache[key] = ja
                translation_calls += actual_calls
                total_source_chars += sum(len(s) for _, s, _ in batch_items)
            if update_headings:
                sync_headings_from_cache()
            if abort_ev.is_set():
                return
            for (_key, src, _ctx), ja in zip(batch_items, translations, strict=True):
                queue_tm_entry("u", src, ja)
            bump_progress(label, delta=len(batch_items), include_count=True)

        return _run

    report("translating", completed, total_units, "タイトル・要旨を翻訳中...", force=True)

    # --- Stage 1: Title, Abstract, and first section heading (ultra-fast TTFR) ---
    if opening_unique:
        stage1_failed = False
        try:
            _run_batch_fail_fast(
                [
                    (src[:30], make_unique_task(key, src, ctx, "タイトル・要旨を翻訳中..."))
                    for key, (src, ctx) in opening_unique.items()
                ],
                max_workers,
            )
        except BaseException:
            stage1_failed = True
            raise
        finally:
            try:
                flush_tm()
            except Exception as tm_exc:
                if not stage1_failed:
                    raise
                logger.debug("TM flush during Stage 1 failure unwind skipped: %s", tm_exc)
    sync_headings_from_cache()

    if partial_ir_cb and (title_en.strip() or abstract_en.strip()):
        partial_ir_cb(build_current_ir())

    # --- Stage 2: Fully overlapped parallel pool (first section + remaining sections + batches) ---
    first_section_blocks = [
        b for b in non_heading_body if first_section_id and b.section_id == first_section_id
    ]
    remaining_body = [
        b for b in non_heading_body if not (first_section_id and b.section_id == first_section_id)
    ]
    section_para_groups: dict[str, list[DocumentBlock]] = {}
    independent_body: list[DocumentBlock] = []
    for b in remaining_body:
        if b.kind == "paragraph":
            sec_key = b.section_id or "__ungrouped__"
            section_para_groups.setdefault(sec_key, []).append(b)
        else:
            independent_body.append(b)

    def make_first_section_task(
        sec_blocks: list[DocumentBlock],
    ) -> Callable[[threading.Event], None]:
        def _run(abort_ev: threading.Event) -> None:
            nonlocal tm_hits
            sec_title = section_titles.get(first_section_id or "", "")
            ctx = f"{base_context}\n現在のセクション: {sec_title}" if sec_title else base_context
            first_history: list[tuple[str, str]] = []
            for b in sec_blocks:
                if abort_ev.is_set():
                    return
                cached = lookup_tm(f"b:{b.id}", b.source_en)
                if cached is not None:
                    with lock:
                        block_translations[b.id] = cached
                        tm_hits += 1
                    if b.kind == "paragraph":
                        first_history.append((b.source_en, cached))
                        if len(first_history) > history_window_size:
                            first_history.pop(0)
                    bump_progress("導入セクションを復元中", include_count=True)
                    continue
                ja = _translate_with_math(
                    translator,
                    b.source_en,
                    style=translation_style,
                    context=ctx,
                    history=first_history[-history_window_size:] if b.kind == "paragraph" else None,
                    glossary=glossary,
                    abort_event=abort_ev,
                )
                with lock:
                    block_translations[b.id] = ja
                if b.kind == "paragraph":
                    first_history.append((b.source_en, ja))
                    if len(first_history) > history_window_size:
                        first_history.pop(0)
                record_call(b.source_en)
                if abort_ev.is_set():
                    return
                queue_tm_entry(f"b:{b.id}", b.source_en, ja)
                bump_progress("導入セクションを翻訳中", include_count=True)
            if not abort_ev.is_set():
                flush_tm()
                if partial_ir_cb:
                    partial_ir_cb(build_current_ir())

        return _run

    def make_section_task(
        sec_key: str,
        sec_blocks: list[DocumentBlock],
    ) -> Callable[[threading.Event], None]:
        def _run(abort_ev: threading.Event) -> None:
            nonlocal tm_hits
            sec_title = section_titles.get(sec_key, "")
            ctx = f"{base_context}\n現在のセクション: {sec_title}" if sec_title else base_context
            sec_history: list[tuple[str, str]] = []
            for b in sec_blocks:
                if abort_ev.is_set():
                    return
                cached = lookup_tm(f"b:{b.id}", b.source_en)
                if cached is not None:
                    with lock:
                        block_translations[b.id] = cached
                        tm_hits += 1
                    sec_history.append((b.source_en, cached))
                    if len(sec_history) > history_window_size:
                        sec_history.pop(0)
                    bump_progress("本文セクションを復元中", include_count=True)
                    continue
                ja = _translate_with_math(
                    translator,
                    b.source_en,
                    style=translation_style,
                    context=ctx,
                    history=sec_history[-history_window_size:] if sec_history else None,
                    glossary=glossary,
                    abort_event=abort_ev,
                )
                with lock:
                    block_translations[b.id] = ja
                sec_history.append((b.source_en, ja))
                if len(sec_history) > history_window_size:
                    sec_history.pop(0)
                record_call(b.source_en)
                if abort_ev.is_set():
                    return
                queue_tm_entry(f"b:{b.id}", b.source_en, ja)
                bump_progress("本文セクションを並列翻訳中", include_count=True)
            if not abort_ev.is_set():
                flush_tm()
                if partial_ir_cb:
                    partial_ir_cb(build_current_ir())

        return _run

    def make_list_item_task(b: DocumentBlock) -> Callable[[threading.Event], None]:
        def _run(abort_ev: threading.Event) -> None:
            nonlocal tm_hits
            if abort_ev.is_set():
                return
            cached = lookup_tm(f"b:{b.id}", b.source_en)
            if cached is not None:
                with lock:
                    block_translations[b.id] = cached
                    tm_hits += 1
                bump_progress("本文・図表を復元中", include_count=True)
                return
            sec_title = section_titles.get(b.section_id or "", "")
            ctx = f"{base_context}\n現在のセクション: {sec_title}" if sec_title else base_context
            ja = _translate_with_math(
                translator,
                b.source_en,
                style=translation_style,
                context=ctx,
                history=None,
                glossary=glossary,
                abort_event=abort_ev,
            )
            with lock:
                block_translations[b.id] = ja
            record_call(b.source_en)
            if abort_ev.is_set():
                return
            queue_tm_entry(f"b:{b.id}", b.source_en, ja)
            bump_progress("本文・図表を並列翻訳中", include_count=True)

        return _run

    stage2_tasks: list[tuple[str, Callable[[threading.Event], None]]] = []
    if first_section_blocks:
        stage2_tasks.append(("sec:first", make_first_section_task(first_section_blocks)))
    for sec_key, sec_blocks in section_para_groups.items():
        stage2_tasks.append((f"sec:{sec_key}", make_section_task(sec_key, sec_blocks)))

    heading_entries = [(k, s, c) for k, (s, c) in remaining_headings_unique.items()]
    for idx, batch in enumerate(
        _group_short_items(heading_entries, batch_max_items, batch_max_chars)
    ):
        stage2_tasks.append(
            (
                f"heading_batch:{idx}",
                make_batch_task(batch, base_context, "見出しを翻訳中", update_headings=True),
            )
        )

    for b in independent_body:
        stage2_tasks.append((f"item:{b.id}", make_list_item_task(b)))
    for key, (src, ctx) in caption_unique.items():
        stage2_tasks.append(
            (f"cap:{src[:24]}", make_unique_task(key, src, ctx, "図表キャプションを翻訳中..."))
        )

    header_entries = [(k, s, c) for k, (s, c) in table_header_unique.items()]
    for idx, batch in enumerate(
        _group_short_items(header_entries, batch_max_items, batch_max_chars)
    ):
        stage2_tasks.append(
            (
                f"tab_hdr:{idx}",
                make_batch_task(
                    batch,
                    f"{base_context}\n表見出し（table headers）",
                    "表見出しをまとめ翻訳中",
                ),
            )
        )

    cell_entries = [(k, s, c) for k, (s, c) in table_cell_unique.items()]
    for idx, batch in enumerate(_group_short_items(cell_entries, batch_max_items, batch_max_chars)):
        stage2_tasks.append(
            (
                f"tab_cell:{idx}",
                make_batch_task(
                    batch,
                    f"{base_context}\n表セル（table cells）",
                    "表セルをまとめ翻訳中",
                ),
            )
        )

    stage2_failed = False
    try:
        _run_batch_fail_fast(stage2_tasks, max_workers)
    except BaseException:
        stage2_failed = True
        raise
    finally:
        try:
            flush_tm()
        except Exception as tm_exc:
            if not stage2_failed:
                raise
            logger.debug("TM flush during failure unwind skipped: %s", tm_exc)
    # Final sync ensures headings whose text matched another bucket are always populated.
    sync_headings_from_cache()

    # Trigger exact-cache hit counting consistently for telemetry logs.
    _ = lookup_cached(title_en)
    _ = lookup_cached(abstract_en)
    for b in blocks:
        if not b.skip_translation and b.kind == "heading":
            _ = lookup_cached(b.source_en)
    for a in assets:
        if a.caption_en.strip():
            _ = lookup_cached(a.caption_en)
        if a.kind == "table":
            for h in a.table_headers_en:
                if not is_numeric_only_cell(h):
                    _ = lookup_cached(h)
            for row in a.table_rows_en:
                for cell in row:
                    if not is_numeric_only_cell(cell):
                        _ = lookup_cached(cell)

    final_ir = build_current_ir()
    translate_sec = time.perf_counter() - t_translate_start
    total_sec = time.perf_counter() - start_time
    saved_duplicates = max(0, cache_hits - len(seen_unique))
    logger.info(
        "[timing] paper=%s pages=%d parse=%.2fs post=%.3fs translate=%.2fs total=%.2fs "
        "calls=%d unique_batch=%d dedup_saved=%d tm_hits=%d skipped_blocks=%d chars=%d sections=%d",
        paper_id,
        page_count,
        parse_sec,
        postprocess_sec,
        translate_sec,
        total_sec,
        translation_calls,
        len(seen_unique),
        saved_duplicates,
        tm_hits,
        skipped_blocks,
        total_source_chars,
        len(section_para_groups),
    )
    report("translating", total_units, total_units, "翻訳完了処理中...", force=True)
    return final_ir


def translate_document_ir(
    *,
    doc_ir: DocumentIR,
    translator: Translator,
    translation_style: TranslationStyle,
    glossary: list[GlossaryTerm],
    history_window_size: int = 4,
    translation_concurrency: int = 4,
    batch_max_items: int = 12,
    batch_max_chars: int = 1400,
    progress_throttle_sec: float = 1.5,
    progress_cb: ProgressCallback | None = None,
    partial_ir_cb: PartialIrCallback | None = None,
    translation_memory: dict[tuple[str, str], str] | None = None,
    tm_save_cb: TmSaveCallback | None = None,
) -> DocumentIR:
    """Re-translate an existing DocumentIR in place, preserving all block_ids and mentions."""
    return _translate_structured_content(
        paper_id=doc_ir.paper_id,
        title_en=doc_ir.metadata.title_en,
        abstract_en=doc_ir.metadata.abstract_en,
        page_count=doc_ir.metadata.page_count,
        parser_backend=doc_ir.metadata.parser_backend,
        sections=doc_ir.sections,
        blocks=doc_ir.blocks,
        assets=doc_ir.assets,
        translator=translator,
        translation_style=translation_style,
        glossary=glossary,
        history_window_size=history_window_size,
        translation_concurrency=translation_concurrency,
        batch_max_items=batch_max_items,
        batch_max_chars=batch_max_chars,
        progress_throttle_sec=progress_throttle_sec,
        progress_cb=progress_cb,
        partial_ir_cb=partial_ir_cb,
        translation_memory=translation_memory,
        tm_save_cb=tm_save_cb,
    )


def retranslate_single_block(
    *,
    doc_ir: DocumentIR,
    target_block_id: str,
    translator: Translator,
    translation_style: TranslationStyle,
    glossary: list[GlossaryTerm],
    custom_context: str | None = None,
    history_window_size: int = 4,
    progress_cb: ProgressCallback | None = None,
) -> DocumentIR:
    """Re-translate exactly one block inside doc_ir while preserving all block_ids."""
    target_idx: int | None = None
    for idx, block in enumerate(doc_ir.blocks):
        if block.id == target_block_id:
            target_idx = idx
            break

    if target_idx is None:
        raise ValueError(f"Block not found: {target_block_id}")

    target_block = doc_ir.blocks[target_idx]
    if target_block.skip_translation:
        raise ValueError(f"Block is marked skip_translation: {target_block_id}")

    if progress_cb:
        progress_cb("translating", 0, 1, "指定ブロックを再翻訳中...")

    # Omit history when overriding translation_style so PFML3 does not get mixed-style demos.
    history: list[tuple[str, str]] = []
    if (
        target_block.kind == "paragraph"
        and history_window_size > 0
        and translation_style == doc_ir.metadata.translation_style
    ):
        for prev in doc_ir.blocks[:target_idx]:
            if prev.kind == "paragraph" and not prev.skip_translation and prev.target_ja.strip():
                history.append((prev.source_en, prev.target_ja))
        history = history[-history_window_size:]

    section_titles = {s.id: s.title_en for s in doc_ir.sections}
    ctx_parts = [f"論文タイトル: {doc_ir.metadata.title_en}"]
    if doc_ir.metadata.abstract_en.strip():
        ctx_parts.append(f"要旨: {doc_ir.metadata.abstract_en[:500]}")
    sec_title = section_titles.get(target_block.section_id or "", "")
    if sec_title:
        ctx_parts.append(f"現在のセクション: {sec_title}")
    if custom_context and custom_context.strip():
        ctx_parts.append(f"追加指示・コンテキスト: {custom_context.strip()}")
    context = "\n".join(ctx_parts)

    new_target_ja = _translate_with_math(
        translator,
        target_block.source_en,
        style=translation_style,
        context=context,
        history=history if history else None,
        glossary=glossary,
    )

    updated_blocks = list(doc_ir.blocks)
    updated_blocks[target_idx] = target_block.model_copy(update={"target_ja": new_target_ja})

    updated_sections = list(doc_ir.sections)
    if target_block.kind == "heading":
        updated_sections = [
            s.model_copy(update={"title_ja": new_target_ja})
            if s.block_id == target_block.id
            or (target_block.section_id and s.id == target_block.section_id)
            else s
            for s in doc_ir.sections
        ]

    if progress_cb:
        progress_cb("translating", 1, 1, "指定ブロックの再翻訳が完了")

    return doc_ir.model_copy(
        update={
            "sections": updated_sections,
            "blocks": updated_blocks,
        }
    )


def run_paper_pipeline(
    *,
    paper_id: str,
    pdf_path: Path,
    asset_output_dir: Path,
    parser: PdfParser,
    translator: Translator,
    translation_style: TranslationStyle,
    glossary: list[GlossaryTerm],
    history_window_size: int = 4,
    translation_concurrency: int = 4,
    batch_max_items: int = 12,
    batch_max_chars: int = 1400,
    max_chunk_words: int = 160,
    max_chunk_sentences: int = 4,
    progress_throttle_sec: float = 1.5,
    progress_cb: ProgressCallback | None = None,
    partial_ir_cb: PartialIrCallback | None = None,
    translation_memory: dict[tuple[str, str], str] | None = None,
    tm_save_cb: TmSaveCallback | None = None,
) -> DocumentIR:
    def report(status: str, current: int, total: int, message: str) -> None:
        if progress_cb:
            progress_cb(status, current, total, message)

    t_start = time.perf_counter()

    report("parsing", 0, 1, "PDF構造を解析中...")
    t_parse_start = time.perf_counter()
    parsed = parser.parse(pdf_path, asset_output_dir)
    parse_sec = time.perf_counter() - t_parse_start

    t_post_start = time.perf_counter()
    chunked_blocks = chunk_long_blocks(
        parsed.blocks,
        max_words=max_chunk_words,
        max_sentences=max_chunk_sentences,
    )
    sections, sectioned_blocks = detect_sections_and_references(chunked_blocks)
    linked_blocks, linked_assets = link_asset_references(sectioned_blocks, parsed.assets)
    postprocess_sec = time.perf_counter() - t_post_start

    return _translate_structured_content(
        paper_id=paper_id,
        title_en=parsed.title_en,
        abstract_en=parsed.abstract_en,
        page_count=parsed.page_count,
        parser_backend=parsed.parser_backend,
        sections=sections,
        blocks=linked_blocks,
        assets=linked_assets,
        translator=translator,
        translation_style=translation_style,
        glossary=glossary,
        history_window_size=history_window_size,
        translation_concurrency=translation_concurrency,
        batch_max_items=batch_max_items,
        batch_max_chars=batch_max_chars,
        progress_throttle_sec=progress_throttle_sec,
        parse_sec=parse_sec,
        postprocess_sec=postprocess_sec,
        t_start=t_start,
        progress_cb=progress_cb,
        partial_ir_cb=partial_ir_cb,
        translation_memory=translation_memory,
        tm_save_cb=tm_save_cb,
    )
