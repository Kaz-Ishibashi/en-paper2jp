from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

from paper2jp_worker.models import DocumentAsset, DocumentBlock


@dataclass
class ParsedDocument:
    title_en: str = ""
    abstract_en: str = ""
    page_count: int = 1
    parser_backend: str = "unknown"
    blocks: list[DocumentBlock] = field(default_factory=list)
    assets: list[DocumentAsset] = field(default_factory=list)


class PdfParser(Protocol):
    def parse(self, pdf_path: Path, asset_output_dir: Path) -> ParsedDocument: ...
