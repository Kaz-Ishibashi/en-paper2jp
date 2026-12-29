from __future__ import annotations

import httpx

from paper2jp_worker.models import GlossaryTerm, TranslationStyle
from paper2jp_worker.translator.pfml3 import STOP_TOKENS, build_pfml3_prompt, clean_pfml3_output


class LlamaCppPlamoTranslator:
    """Calls a local llama.cpp server (/completion) running GGUF PLaMo 3 Translate."""

    backend_name = "llamacpp_plamo"

    def __init__(
        self,
        base_url: str,
        model_name: str = "plamo-3-translate-gguf",
        *,
        max_tokens: int = 2048,
        max_prompt_chars: int = 20000,
        timeout_sec: float = 180.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.model_name = model_name
        self.max_tokens = max_tokens
        self.max_prompt_chars = max_prompt_chars
        self._client = httpx.Client(timeout=timeout_sec)

    def translate(
        self,
        text: str,
        *,
        style: TranslationStyle,
        context: str | None = None,
        history: list[tuple[str, str]] | None = None,
        glossary: list[GlossaryTerm] | None = None,
    ) -> str:
        prompt = build_pfml3_prompt(
            text,
            style=style,
            context=context,
            history=history,
            glossary=glossary,
            max_prompt_chars=self.max_prompt_chars,
        )
        resp = self._client.post(
            f"{self.base_url}/completion",
            json={
                "prompt": prompt,
                "temperature": 0.0,
                "n_predict": self.max_tokens,
                "stop": STOP_TOKENS,
            },
        )
        resp.raise_for_status()
        data = resp.json()
        return clean_pfml3_output(str(data.get("content", "")))
