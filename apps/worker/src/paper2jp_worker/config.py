from pathlib import Path
from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict


class WorkerSettings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    database_url: str = "postgres://paper2jp:paper2jp@localhost:5432/paper2jp"
    storage_dir: Path = Path("./data/storage")

    parser_backend: Literal["docling", "lightweight"] = "docling"
    docling_device: Literal["auto", "cpu", "cuda"] = "auto"
    docling_do_ocr: bool = False
    docling_auto_ocr: bool = True
    docling_formula_enrichment: bool = False
    docling_images_scale: float = 1.5
    docling_table_mode: Literal["fast", "accurate"] = "fast"
    docling_pdf_backend: Literal["dlparse_v4", "pypdfium2"] = "dlparse_v4"
    docling_layout_batch_size: int = 32
    docling_table_batch_size: int = 4
    docling_ocr_batch_size: int = 4
    docling_num_threads: int = 0
    docling_max_pages: int = 120
    docling_timeout_sec: float = 300.0

    translator_backend: Literal["vllm_plamo", "llamacpp_plamo", "mock"] = "vllm_plamo"
    vllm_base_url: str = "http://vllm:8000"
    vllm_api_key: str = ""
    plamo_model: str = "pfnet/plamo-3-translate-8b-FP8"
    plamo_max_tokens: int = 2048
    plamo_max_prompt_chars: int = 24000
    llamacpp_base_url: str = "http://localhost:8080"

    worker_poll_interval_sec: float = 2.0
    translation_concurrency: int = 4
    translation_batch_max_items: int = 12
    translation_batch_max_chars: int = 1400
    history_window_size: int = 4
    max_chunk_words: int = 160
    max_chunk_sentences: int = 4
    max_job_attempts: int = 3
    job_lease_timeout_minutes: int = 10
    progress_throttle_sec: float = 1.5
