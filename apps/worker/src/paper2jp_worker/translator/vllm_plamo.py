from __future__ import annotations

import time

import httpx

from paper2jp_worker.models import GlossaryTerm, TranslationStyle
from paper2jp_worker.translator.pfml3 import STOP_TOKENS, build_pfml3_prompt, clean_pfml3_output


class VllmPlamoTranslator:
    """Calls vLLM OpenAI-compatible Completions API with raw PFML3 prompts."""

    backend_name = "vllm_plamo"

    def __init__(
        self,
        base_url: str,
        model_name: str,
        *,
        max_tokens: int = 2048,
        max_prompt_chars: int = 24000,
        timeout_sec: float = 120.0,
        max_retries: int = 3,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.model_name = model_name
        self.max_tokens = max_tokens
        self.max_prompt_chars = max_prompt_chars
        self.timeout_sec = timeout_sec
        self.max_retries = max_retries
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
        payload = {
            "model": self.model_name,
            "prompt": prompt,
            "temperature": 0,
            "max_tokens": self.max_tokens,
            "stop": STOP_TOKENS,
            "add_special_tokens": True,
        }

        last_err: Exception | None = None
        for attempt in range(1, self.max_retries + 1):
            try:
                resp = self._client.post(f"{self.base_url}/v1/completions", json=payload)
                resp.raise_for_status()
                data = resp.json()
                raw_text = data["choices"][0]["text"]
                return clean_pfml3_output(raw_text)
            except (httpx.HTTPError, KeyError, IndexError) as exc:
                last_err = exc
                if attempt < self.max_retries:
                    time.sleep(1.5 * attempt)
        raise RuntimeError(
            f"vLLM PLaMo translation failed after {self.max_retries} attempts: {last_err}"
        )
