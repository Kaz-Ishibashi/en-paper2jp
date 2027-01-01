from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

TranslationStyle = Literal["plain", "polite"]
BlockKind = Literal["heading", "paragraph", "list_item", "formula", "code", "reference"]
AssetKind = Literal["figure", "table"]


class GlossaryTerm(BaseModel):
    source: str
    target: str


class AssetMention(BaseModel):
    model_config = ConfigDict(extra="forbid")

    asset_id: str
    label: str
    start: int = Field(ge=0)
    end: int = Field(ge=0)


class DocumentMetadata(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title_en: str = ""
    title_ja: str = ""
    abstract_en: str = ""
    abstract_ja: str = ""
    page_count: int = Field(default=0, ge=0)
    parser_backend: str = "docling"
    translator_backend: str = "mock"
    translation_model: str = "mock-plamo-3"
    translation_style: TranslationStyle = "plain"


class DocumentSection(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    level: int = Field(ge=1, le=6)
    title_en: str
    title_ja: str = ""
    block_id: str
    is_references: bool = False


class DocumentBlock(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    order: int = Field(ge=0)
    kind: BlockKind
    level: int | None = Field(default=None, ge=1, le=6)
    section_id: str | None = None
    page: int = Field(default=1, ge=1)
    source_en: str
    target_ja: str = ""
    latex: str | None = None
    image_path: str | None = None
    skip_translation: bool = False
    mentions: list[AssetMention] = Field(default_factory=list)


class DocumentAsset(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    kind: AssetKind
    label: str
    canonical_key: str
    original_after_block_id: str | None = None
    first_mention_block_id: str | None = None
    page: int = Field(default=1, ge=1)
    caption_en: str = ""
    caption_ja: str = ""
    image_path: str | None = None
    table_headers_en: list[str] = Field(default_factory=list)
    table_headers_ja: list[str] = Field(default_factory=list)
    table_rows_en: list[list[str]] = Field(default_factory=list)
    table_rows_ja: list[list[str]] = Field(default_factory=list)


class DocumentIR(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal["1.0"] = "1.0"
    paper_id: str
    metadata: DocumentMetadata
    sections: list[DocumentSection] = Field(default_factory=list)
    blocks: list[DocumentBlock] = Field(default_factory=list)
    assets: list[DocumentAsset] = Field(default_factory=list)
