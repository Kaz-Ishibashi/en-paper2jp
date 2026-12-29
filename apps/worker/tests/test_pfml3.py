from paper2jp_worker.models import GlossaryTerm
from paper2jp_worker.translator.pfml3 import (
    STOP_TOKENS,
    build_pfml3_prompt,
    clean_pfml3_output,
    filter_relevant_glossary,
)


def test_filter_relevant_glossary() -> None:
    terms = [
        GlossaryTerm(source="self-attention", target="自己注意機構"),
        GlossaryTerm(source="hazard ratio", target="ハザード比"),
    ]
    matched = filter_relevant_glossary("We evaluate self-attention efficiency.", terms)
    assert len(matched) == 1
    assert matched[0].target == "自己注意機構"


def test_build_pfml3_prompt_exact_order() -> None:
    prompt = build_pfml3_prompt(
        "The baseline uses self-attention.",
        style="plain",
        context="Academic ML paper",
        history=[("First sentence.", "最初の文である。")],
        glossary=[
            GlossaryTerm(source="self-attention", target="自己注意機構"),
            GlossaryTerm(source="unused term", target="未使用"),
        ],
    )
    expected_prefix = (
        "<|plamo:tag|>dataset<|plamo:msg|>translation"
        "<|plamo:tag|>context<|plamo:msg|>Academic ML paper"
        "<|plamo:tag|>input<|plamo:key|>lang<|plamo:val|>en<|plamo:msg|>First sentence."
        "<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>ja<|plamo:key|>form<|plamo:val|>plain<|plamo:msg|>最初の文である。"
        "<|plamo:tag|>glossary<|plamo:index|>self-attention<|plamo:item|>自己注意機構"
        "<|plamo:tag|>input<|plamo:key|>lang<|plamo:val|>en<|plamo:msg|>"
        "The baseline uses self-attention."
        "<|plamo:tag|>output<|plamo:key|>lang<|plamo:val|>ja"
        "<|plamo:key|>form<|plamo:val|>plain<|plamo:msg|>"
    )
    assert prompt == expected_prefix
    assert "unused term" not in prompt


def test_build_pfml3_prompt_trims_oldest_history() -> None:
    prompt = build_pfml3_prompt(
        "Current text.",
        history=[
            ("OLD_PAIR_" + "x" * 200, "古い訳"),
            ("RECENT_PAIR", "新しい訳"),
        ],
        max_prompt_chars=440,
    )
    assert "OLD_PAIR_" not in prompt
    assert "RECENT_PAIR" in prompt


def test_clean_pfml3_output() -> None:
    assert clean_pfml3_output("翻訳結果である。<|plamo:tag|>extra") == "翻訳結果である。"
    assert clean_pfml3_output("  結果です。<|plamo:bos|>") == "結果です。"
    assert "<|plamo:tag|>" in STOP_TOKENS
    assert "<|plamo:bos|>" in STOP_TOKENS
