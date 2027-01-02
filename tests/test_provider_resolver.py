"""Tests for the provider resolver's fallback when a model hint names no provider."""

import inspect
import logging
import sys
import types
from unittest.mock import MagicMock, patch

import pytest

from llm.core.model_resolver import ModelResolver
from llm.core.types import ProviderType
from llm.providers import resolver
from llm.providers.claude import ClaudeProvider
from llm.providers.ollama import OllamaProvider
from llm.providers.openai import OpenAIProvider


class _FakeProvider:
    def __init__(self, **kwargs: str) -> None:
        self.kwargs = kwargs


@pytest.mark.unit
def test_unrecognized_model_falls_back_to_gemini_with_a_warning(monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture) -> None:
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    with caplog.at_level(logging.WARNING, logger="llm.providers.resolver"):
        assert resolver._provider_from_hint("mystery-model-1") == "gemini"
    assert "mystery-model-1" in caplog.text
    assert "falling back to 'gemini'" in caplog.text


@pytest.mark.unit
def test_unrecognized_model_falls_back_to_llm_provider_when_set(monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture) -> None:
    monkeypatch.setenv("LLM_PROVIDER", "Groq")
    with caplog.at_level(logging.WARNING, logger="llm.providers.resolver"):
        assert resolver._provider_from_hint("mystery-model-1") == "groq"
    assert "falling back to 'groq'" in caplog.text


@pytest.mark.unit
def test_recognized_model_resolves_without_a_warning(caplog: pytest.LogCaptureFixture) -> None:
    with caplog.at_level(logging.WARNING, logger="llm.providers.resolver"):
        assert resolver._provider_from_hint("claude-sonnet-4-5") == "claude"
        assert resolver._provider_from_hint("deepseek-flash") == "deepseek"
        assert resolver._provider_from_hint("meta-llama/llama-3-70b") == "openrouter"
    assert caplog.text == ""


@pytest.mark.unit
def test_a_resolver_error_falls_back_with_the_error_in_the_warning(monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture) -> None:
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    with (
        patch.object(ModelResolver, "provider_of", side_effect=ValueError("catalog unreadable")),
        caplog.at_level(logging.WARNING, logger="llm.providers.resolver"),
    ):
        assert resolver._provider_from_hint("any-model") == "gemini"
    assert "ValueError('catalog unreadable')" in caplog.text
    assert "Traceback" in caplog.text


@pytest.mark.unit
def test_provider_of_names_the_provider_or_returns_none() -> None:
    assert ModelResolver.provider_of("claude-sonnet-4-5") == "claude"
    assert ModelResolver.provider_of("meta-llama/llama-3-70b") == "openrouter"
    assert ModelResolver.provider_of("llama-3.3-70b-versatile") == "groq"
    assert ModelResolver.provider_of("mystery-model-1") is None
    assert ModelResolver._provider_for("mystery-model-1") == "gemini"
    assert ModelResolver._provider_for("mystery-model-1", expected="groq") == "groq"


@pytest.mark.unit
def test_get_provider_builds_the_fallback_provider_and_says_so(monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture) -> None:
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    monkeypatch.setitem(resolver._PROVIDER_MAP, ProviderType.GEMINI, _FakeProvider)
    with caplog.at_level(logging.WARNING, logger="llm.providers.resolver"):
        provider = resolver.get_provider(model="mystery-model-1")
    assert isinstance(provider, _FakeProvider)
    assert provider.kwargs == {"model": "mystery-model-1"}
    assert "No provider recognizes model 'mystery-model-1'" in caplog.text


@pytest.mark.unit
def test_get_provider_without_a_hint_uses_the_default_quietly(monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture) -> None:
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    monkeypatch.setitem(resolver._PROVIDER_MAP, ProviderType.GEMINI, _FakeProvider)
    with caplog.at_level(logging.WARNING, logger="llm.providers.resolver"):
        assert isinstance(resolver.get_provider(), _FakeProvider)
    assert caplog.text == ""


@pytest.mark.unit
def test_every_registered_provider_accepts_model_kwarg() -> None:
    """Every provider in _PROVIDER_MAP must accept the model kwarg forwarded by get_provider(model=...)."""
    for provider_type, provider_cls in resolver._PROVIDER_MAP.items():
        sig = inspect.signature(provider_cls.__init__)
        accepts_model = "model" in sig.parameters or any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
        )
        assert accepts_model, f"{provider_type.value} ({provider_cls.__name__}) must accept model or **kwargs"


@pytest.mark.unit
def test_get_provider_with_model_hint_instantiates_ollama(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LLM_PROVIDER", raising=False)
    provider = resolver.get_provider(model="qwen3:8b")
    assert isinstance(provider, OllamaProvider)

    # Also covers prompt.py's get_provider(model=None) when LLM_PROVIDER=ollama.
    monkeypatch.setenv("LLM_PROVIDER", "ollama")
    provider_default = resolver.get_provider(model=None)
    assert isinstance(provider_default, OllamaProvider)


@pytest.mark.unit
def test_get_provider_with_model_hint_instantiates_openai(monkeypatch: pytest.MonkeyPatch) -> None:
    fake_openai = types.ModuleType("openai")
    fake_openai.OpenAI = MagicMock()
    monkeypatch.setitem(sys.modules, "openai", fake_openai)
    monkeypatch.setattr("llm.providers.openai._OPENAI_AVAILABLE", True)
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-key")

    provider = resolver.get_provider(model="gpt-4o")
    assert isinstance(provider, OpenAIProvider)


@pytest.mark.unit
def test_get_provider_with_model_hint_instantiates_claude(monkeypatch: pytest.MonkeyPatch) -> None:
    fake_anthropic = types.ModuleType("anthropic")
    fake_anthropic.Anthropic = MagicMock()
    monkeypatch.setitem(sys.modules, "anthropic", fake_anthropic)
    monkeypatch.setattr("llm.providers.claude._ANTHROPIC_AVAILABLE", True)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test-key")

    provider = resolver.get_provider(model="claude-sonnet-4-5")
    assert isinstance(provider, ClaudeProvider)
