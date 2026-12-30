from __future__ import annotations

import time

import httpx

from paper2jp_worker.models import GlossaryTerm, TranslationStyle
from paper2jp_worker.translator.pfml3 import (
    STOP_TOKENS,
    build_pfml3_prompt,
    clean_pfml3_output,
    compute_dynamic_max_tokens,
)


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
        max_retries: int = 3,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.model_name = model_name
        self.max_tokens = max_tokens
        self.max_prompt_chars = max_prompt_chars
        self.max_retries = max_retries
        self._client = httpx.Client(
            timeout=httpx.Timeout(connect=10.0, read=timeout_sec, write=30.0, pool=30.0)
        )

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
        n_predict = compute_dynamic_max_tokens(text, self.max_tokens)
        last_err: Exception | None = None
        for attempt in range(1, self.max_retries + 1):
            try:
                resp = self._client.post(
                    f"{self.base_url}/completion",
                    json={
                        "prompt": prompt,
                        "temperature": 0.0,
                        "n_predict": n_predict,
                        "stop": STOP_TOKENS,
                    },
                )
                resp.raise_for_status()
                data = resp.json()
                if data.get("stopped_limit"):
                    raise RuntimeError("llama.cpp output truncated (stopped_limit)")
                cleaned = clean_pfml3_output(str(data.get("content", "")))
                if text.strip() and not cleaned:
                    raise RuntimeError("llama.cpp returned empty translation output")
                return cleaned
            except httpx.HTTPError as exc:
                last_err = exc
                if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code < 500:
                    raise RuntimeError(f"llama.cpp non-retryable HTTP error: {exc}") from exc
                if attempt < self.max_retries:
                    time.sleep(1.5 * attempt)
            except (ValueError, RuntimeError) as exc:
                last_err = exc
                if attempt < self.max_retries:
                    time.sleep(1.5 * attempt)
        raise RuntimeError(
            f"llama.cpp PLaMo translation failed after {self.max_retries} attempts: {last_err}"
        )
