from __future__ import annotations

from typing import Protocol

from paper2jp_worker.models import GlossaryTerm, TranslationStyle


class Translator(Protocol):
    model_name: str
    backend_name: str

    def translate(
        self,
        text: str,
        *,
        style: TranslationStyle,
        context: str | None = None,
        history: list[tuple[str, str]] | None = None,
        glossary: list[GlossaryTerm] | None = None,
    ) -> str: ...
