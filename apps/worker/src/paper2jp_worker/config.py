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
    docling_formula_enrichment: bool = False

    translator_backend: Literal["vllm_plamo", "llamacpp_plamo", "mock"] = "vllm_plamo"
    vllm_base_url: str = "http://vllm:8000"
    plamo_model: str = "pfnet/plamo-3-translate-8b-FP8"
    plamo_max_tokens: int = 2048
    plamo_max_prompt_chars: int = 24000
    llamacpp_base_url: str = "http://localhost:8080"

    worker_poll_interval_sec: float = 2.0
    translation_concurrency: int = 4
    history_window_size: int = 4
    max_chunk_words: int = 160
    max_chunk_sentences: int = 4
