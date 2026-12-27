"""AixyLLM surface errors: the failures that used to surface as empty JSON deep in the pipeline."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from types import SimpleNamespace

import httpx2
import openai
import pytest

from daily_podcast.aixy.llm import AixyInferenceError, AixyLLM
from daily_podcast.config import Settings


def _client(message: SimpleNamespace, model: str = "deepseek-v4-pro-0813") -> SimpleNamespace:
    response = SimpleNamespace(
        model=model,
        usage=None,
        choices=[SimpleNamespace(message=message, finish_reason=message.finish_reason)],
    )

    class Completions:
        async def create(self, **_: object) -> SimpleNamespace:
            return response

    return SimpleNamespace(chat=SimpleNamespace(completions=Completions()))


def _llm(client: SimpleNamespace) -> AixyLLM:
    settings = Settings.from_env()
    return AixyLLM(settings, session_id="test", client=client)  # type: ignore[arg-type]


def _capturing_client(message: SimpleNamespace) -> tuple[SimpleNamespace, dict[str, object]]:
    seen: dict[str, object] = {}
    response = SimpleNamespace(
        model="deepseek-v4.1-flash-1017",
        usage=None,
        choices=[SimpleNamespace(message=message, finish_reason=message.finish_reason)],
    )

    class Completions:
        async def create(self, **kwargs: object) -> SimpleNamespace:
            seen.update(kwargs)
            return response

    return SimpleNamespace(chat=SimpleNamespace(completions=Completions())), seen


def test_a_stage_budget_keeps_its_cap_without_max_tokens(monkeypatch):
    monkeypatch.delenv("AIXY_MAX_TOKENS", raising=False)
    client, seen = _capturing_client(SimpleNamespace(content="OK", finish_reason="stop"))
    llm = AixyLLM(Settings.from_env(), session_id="test", client=client)  # type: ignore[arg-type]
    asyncio.run(llm.chat([{"role": "user", "content": "hola"}], max_tokens=1200))
    assert seen["max_tokens"] == 1200


def test_max_tokens_raises_the_floor_but_never_cuts_a_bigger_stage_budget(monkeypatch):
    monkeypatch.setenv("AIXY_MAX_TOKENS", "4000")
    client, seen = _capturing_client(SimpleNamespace(content="OK", finish_reason="stop"))
    llm = AixyLLM(Settings.from_env(), session_id="test", client=client)  # type: ignore[arg-type]
    asyncio.run(llm.chat([{"role": "user", "content": "hola"}], max_tokens=1200))
    assert seen["max_tokens"] == 4000  # room for a reasoning target
    client2, seen2 = _capturing_client(SimpleNamespace(content="OK", finish_reason="stop"))
    llm2 = AixyLLM(Settings.from_env(), session_id="test", client=client2)  # type: ignore[arg-type]
    asyncio.run(llm2.chat([{"role": "user", "content": "hola"}], max_tokens=8000))
    assert seen2["max_tokens"] == 8000  # the script stage keeps its own, larger cap


def test_empty_content_from_a_reasoning_target_names_the_cause():
    message = SimpleNamespace(content="", reasoning_content="pensando…", finish_reason="length")
    with pytest.raises(AixyInferenceError, match="reasoning and returned no content"):
        asyncio.run(_llm(_client(message)).chat([{"role": "user", "content": "hola"}]))


def test_empty_content_with_tool_calls_is_a_normal_step():
    call = SimpleNamespace(
        id="1", type="function", function=SimpleNamespace(name="x", arguments="{}")
    )
    message = SimpleNamespace(content="", tool_calls=[call], finish_reason="tool_calls")
    result = asyncio.run(_llm(_client(message)).chat([{"role": "user", "content": "hola"}]))
    assert result.tool_calls[0].function.name == "x"


def _budget_client(needs: int) -> tuple[SimpleNamespace, list[int]]:
    """A reasoning target: it spends up to ``needs`` tokens thinking, so a smaller budget ends
    with finish_reason=length and no content, and a bigger one gets an answer."""
    asked: list[int] = []

    class Completions:
        async def create(self, **kwargs: object) -> SimpleNamespace:
            budget = int(kwargs["max_tokens"])  # type: ignore[call-overload]
            asked.append(budget)
            if budget < needs:
                message = SimpleNamespace(content="", finish_reason="length")
            else:
                message = SimpleNamespace(content="listo", finish_reason="stop")
            return SimpleNamespace(
                model="ergo",
                usage=None,
                choices=[SimpleNamespace(message=message, finish_reason=message.finish_reason)],
            )

    return SimpleNamespace(chat=SimpleNamespace(completions=Completions())), asked


def test_a_reasoning_target_that_runs_out_of_budget_is_asked_again_with_double(monkeypatch):
    """2026-12-17 and 12-18: 'ergo' needed about 21,000 tokens for the script and the stage asked
    for 16,000. Repeating the same request cannot help (the gateway replays its stored answer),
    so the next request asks for more."""
    monkeypatch.delenv("AIXY_MAX_TOKENS", raising=False)
    client, asked = _budget_client(needs=20_000)
    llm = AixyLLM(Settings.from_env(), session_id="test", client=client)  # type: ignore[arg-type]

    message = asyncio.run(llm.chat([{"role": "user", "content": "hola"}], max_tokens=16_000))

    assert message.content == "listo"
    assert asked == [16_000, 32_000]
    assert llm.usage.calls == 2  # both requests are counted


def test_the_budget_stops_doubling_at_the_ceiling_and_the_error_says_what_was_spent(monkeypatch):
    monkeypatch.delenv("AIXY_MAX_TOKENS", raising=False)
    client, asked = _budget_client(needs=10**9)
    llm = AixyLLM(Settings.from_env(), session_id="test", client=client)  # type: ignore[arg-type]

    with pytest.raises(AixyInferenceError, match="used all 64000 tokens on reasoning"):
        asyncio.run(llm.chat([{"role": "user", "content": "hola"}], max_tokens=16_000))

    assert asked == [16_000, 32_000, 64_000]


def test_a_budget_that_is_enough_is_asked_once(monkeypatch):
    monkeypatch.delenv("AIXY_MAX_TOKENS", raising=False)
    client, asked = _budget_client(needs=1_000)
    llm = AixyLLM(Settings.from_env(), session_id="test", client=client)  # type: ignore[arg-type]

    asyncio.run(llm.chat([{"role": "user", "content": "hola"}], max_tokens=1_200))

    assert asked == [1_200]


def _chunk(
    content: str | None = None, *, thought: bool = False, finish_reason: str | None = None
) -> SimpleNamespace:
    extra = {"extra_content": {"google": {"thought": True}}} if thought else {}
    delta = SimpleNamespace(content=content, model_extra=extra)
    return SimpleNamespace(
        model="google/gemini-4-hydrogen",
        usage=None,
        choices=[SimpleNamespace(delta=delta, finish_reason=finish_reason)],
    )


def _streaming_client(
    *chunks: SimpleNamespace | Exception, refuses_thoughts: bool = False
) -> tuple[SimpleNamespace, list[dict[str, object]]]:
    asked: list[dict[str, object]] = []

    async def stream() -> AsyncIterator[SimpleNamespace]:
        for chunk in chunks:
            if isinstance(chunk, Exception):
                raise chunk
            yield chunk

    class Completions:
        async def create(self, **kwargs: object) -> AsyncIterator[SimpleNamespace]:
            asked.append(kwargs)
            if refuses_thoughts and "extra_body" in kwargs:
                response = httpx2.Response(400, request=httpx2.Request("POST", "https://aixy.test"))
                raise openai.BadRequestError("unknown field", response=response, body=None)
            return stream()

    return SimpleNamespace(chat=SimpleNamespace(completions=Completions())), asked


USAGE = SimpleNamespace(
    model=None, usage=SimpleNamespace(prompt_tokens=10, completion_tokens=5), choices=[]
)


def test_a_streamed_answer_leaves_the_thought_summaries_out_and_counts_the_usage():
    client, asked = _streaming_client(
        _chunk("**Planning**", thought=True),
        _chunk("ho"),
        _chunk("la", finish_reason="stop"),
        USAGE,
    )
    llm = _llm(client)

    message = asyncio.run(llm.chat([{"role": "user", "content": "hola"}], stream=True))

    assert message.content == "hola"
    assert asked[0]["stream"] is True
    assert "include_thoughts" in str(asked[0]["extra_body"])
    assert llm.usage.completion_tokens == 5
    assert llm.usage.models == {"google/gemini-4-hydrogen": 1}


def test_a_provider_that_refuses_thought_summaries_is_asked_without_them():
    client, asked = _streaming_client(_chunk("hola", finish_reason="stop"), refuses_thoughts=True)

    message = asyncio.run(_llm(client).chat([{"role": "user", "content": "hola"}], stream=True))

    assert message.content == "hola"
    assert ["extra_body" in request for request in asked] == [True, False]


@pytest.mark.parametrize("ending", [[], [httpx2.ReadError("connection lost")]])
def test_a_stream_that_is_cut_short_fails_instead_of_returning_half_an_answer(ending):
    client, _ = _streaming_client(_chunk('{"title": "Hoy'), *ending)

    with pytest.raises(AixyInferenceError, match="stopped mid-answer"):
        asyncio.run(_llm(client).chat([{"role": "user", "content": "hola"}], stream=True))


def test_a_streamed_request_cannot_offer_tools():
    client, asked = _streaming_client()

    with pytest.raises(ValueError, match="cannot offer tools"):
        asyncio.run(_llm(client).chat([], tools=[{"type": "function"}], stream=True))

    assert asked == []
