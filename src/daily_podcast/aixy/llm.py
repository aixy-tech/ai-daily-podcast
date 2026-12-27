"""Inference through the Aixy gateway (OpenAI-compatible Chat Completions).

The code never names a concrete model. It asks for a routing model (``aixy/podcast-agent`` by
default) and Aixy decides which provider and model serve each request. The resolved model is
recorded so every run reports what Aixy actually chose.
"""

from __future__ import annotations

import logging
from collections import Counter
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any, TypeVar, cast

import httpx2
import openai
from openai import AsyncOpenAI
from openai.types.chat import ChatCompletionMessageParam
from pydantic import BaseModel, ValidationError

from daily_podcast.config import Settings
from daily_podcast.errors import PodcastError
from daily_podcast.textutil import extract_json

M = TypeVar("M", bound=BaseModel)

log = logging.getLogger(__name__)

SESSION_HEADER = "X-Aixy-Session-ID"

# A reasoning routing target spends an unpredictable share of the budget thinking before it
# answers: the script stage needed 18,000 to 21,000 tokens for a 2,700-token script. When one
# runs out, the request is repeated with double the budget, up to this ceiling. A larger budget
# is also a different request, so the gateway does not replay the empty answer it stored.
MAX_REASONING_BUDGET = 64_000

# A routing target must start responding within its timeout (120 s at most). Without streaming that
# covers the whole answer, and even a streamed Gemini answer stays silent until the model has
# finished thinking, unless it is asked for its thought summaries. With them the response starts
# in seconds, so a long answer can keep its full reasoning.
THOUGHT_SUMMARIES = {
    "extra_body": {"google": {"thinking_config": {"include_thoughts": True}}},
}


class AixyInferenceError(PodcastError):
    """The gateway rejected or failed a model request."""


class LLMOutputError(PodcastError):
    """The model kept replying with output that does not match the expected schema."""


@dataclass
class UsageStats:
    calls: int = 0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    models: Counter[str] = field(default_factory=Counter)

    def record(self, response: Any) -> None:
        self.calls += 1
        if getattr(response, "model", None):
            self.models[response.model] += 1
        usage = getattr(response, "usage", None)
        if usage is not None:
            self.prompt_tokens += usage.prompt_tokens or 0
            self.completion_tokens += usage.completion_tokens or 0

    def as_dict(self) -> dict[str, Any]:
        return {
            "calls": self.calls,
            "prompt_tokens": self.prompt_tokens,
            "completion_tokens": self.completion_tokens,
            "resolved_models": dict(self.models.most_common()),
        }


class AixyLLM:
    def __init__(
        self,
        settings: Settings,
        *,
        session_id: str,
        client: AsyncOpenAI | None = None,
    ) -> None:
        if client is None:
            settings.require_inference()
            client = AsyncOpenAI(
                api_key=settings.aixy_api_key,
                base_url=settings.aixy_base_url,
                # Groups every request of a run under one session in Aixy → Activity → Sessions.
                default_headers={SESSION_HEADER: session_id},
                max_retries=3,
                timeout=300,
            )
        self.model = settings.model
        self.session_id = session_id
        self.usage = UsageStats()
        self._client = client
        self._settings = settings

    async def chat(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        max_tokens: int | None = None,
        stream: bool = False,
    ) -> Any:
        """Send one Chat Completions request and return the assistant message.

        ``stream`` is for long text answers: it keeps a target that thinks for minutes inside the
        route's response timeout. It returns text only, so it cannot be combined with ``tools``.
        """
        if stream and tools:
            raise ValueError("a streamed request returns text only; it cannot offer tools")
        kwargs: dict[str, Any] = {}
        if tools:
            kwargs["tools"] = tools
        # Reasoning routing targets spend the budget on reasoning_content before they answer:
        # a stage's own cap is a floor-raising suggestion once AIXY_MAX_TOKENS is set, never a
        # cut — the cap only bounds the answer, it does not force one that long.
        budget = max_tokens or 0
        if self._settings.max_tokens:
            budget = max(budget, self._settings.max_tokens)
        while True:
            if budget:
                kwargs["max_tokens"] = budget
            response = await self._request(messages, kwargs, stream=stream)
            choice = response.choices[0]
            text = (choice.message.content or "").strip()
            outcome = getattr(choice, "finish_reason", None)
            if text or outcome != "length" or not budget or budget >= MAX_REASONING_BUDGET:
                break
            budget = min(budget * 2, MAX_REASONING_BUDGET)
            log.warning(
                "%r resolved to %r, which spent the budget on reasoning; asking again with %d",
                self.model,
                getattr(response, "model", "?"),
                budget,
            )
        max_tokens = budget
        message = choice.message
        if not text and outcome == "length":
            # Reasoning targets (deepseek-v4*, glm-5*, ergo) spend the whole budget on
            # ``reasoning_content`` and finish before writing an answer: the pipeline then parses
            # an empty string and fails somewhere unrelated. Fail here, with the real cause.
            raise AixyInferenceError(
                f"{self.model!r} resolved to {getattr(response, 'model', '?')!r}, which used all "
                f"{max_tokens or 'its'} tokens on reasoning and returned no content. Point the "
                "routing model at a non-reasoning target (qwen-flash, claude-haiku) or raise "
                "AIXY_MAX_TOKENS."
            )
        return message

    async def _request(
        self, messages: list[dict[str, Any]], kwargs: dict[str, Any], *, stream: bool = False
    ) -> Any:
        """One Chat Completions call, with the gateway's failures named and the usage counted."""
        try:
            # Plain dicts keep the agent loop provider-agnostic (e.g. reasoning_content echoes).
            if stream:
                response = await self._streamed(messages, kwargs)
            else:
                response = await self._client.chat.completions.create(
                    model=self.model,
                    messages=cast("list[ChatCompletionMessageParam]", messages),
                    **kwargs,
                )
        except openai.NotFoundError as exc:
            raise AixyInferenceError(
                f"Aixy could not resolve model {self.model!r}: {exc.message}. "
                "Make sure the routing model exists in the project that owns AIXY_API_KEY."
            ) from exc
        except openai.APIStatusError as exc:
            raise AixyInferenceError(
                f"Aixy returned HTTP {exc.status_code} for {self.model!r}: {exc.message}"
            ) from exc
        except openai.APIConnectionError as exc:
            raise AixyInferenceError(f"Could not reach the Aixy gateway: {exc}") from exc
        except (openai.APIError, httpx2.HTTPError) as exc:
            # Once a stream has started, the SDK neither retries nor wraps transport failures.
            raise AixyInferenceError(f"{self.model!r} stopped mid-answer: {exc}") from exc

        self.usage.record(response)
        if not response.choices:
            raise AixyInferenceError(f"{self.model!r} returned no choices")
        return response

    async def _streamed(self, messages: list[dict[str, Any]], kwargs: dict[str, Any]) -> Any:
        """Stream one text answer and return it in the shape of a complete response."""
        request: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "stream": True,
            "stream_options": {"include_usage": True},
            **kwargs,
        }
        create = cast(Any, self._client.chat.completions.create)
        try:
            chunks = await create(**request, extra_body=THOUGHT_SUMMARIES)
        except openai.BadRequestError as exc:
            # The route decides the provider, and one that is not Gemini may refuse the option.
            log.info("%r refused thought summaries, asking without them: %s", self.model, exc)
            chunks = await create(**request)

        parts: list[str] = []
        model = usage = finish_reason = None
        async for chunk in chunks:
            model = chunk.model or model
            usage = chunk.usage or usage
            if not chunk.choices:
                continue
            choice = chunk.choices[0]
            finish_reason = choice.finish_reason or finish_reason
            extra = (choice.delta.model_extra or {}).get("extra_content") or {}
            is_thought = (extra.get("google") or {}).get("thought")
            if choice.delta.content and not is_thought:
                parts.append(choice.delta.content)
        if finish_reason is None:
            raise AixyInferenceError(f"{self.model!r} stopped mid-answer: the stream was cut short")
        message = SimpleNamespace(content="".join(parts), tool_calls=None)
        return SimpleNamespace(
            model=model,
            usage=usage,
            choices=[SimpleNamespace(message=message, finish_reason=finish_reason)],
        )

    async def complete_json(
        self,
        *,
        system: str,
        user: str,
        schema: type[M],
        attempts: int = 2,
        max_tokens: int | None = None,
        stream: bool = False,
    ) -> M:
        """Ask for a JSON reply and validate it, feeding validation errors back once."""
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ]
        last_error: Exception | None = None
        for _ in range(attempts):
            message = await self.chat(messages, max_tokens=max_tokens, stream=stream)
            text = message.content or ""
            try:
                return schema.model_validate(extract_json(text))
            except (ValueError, ValidationError) as exc:
                last_error = exc
                messages += [
                    {"role": "assistant", "content": text},
                    {
                        "role": "user",
                        "content": (
                            "Your reply could not be parsed or did not match the required "
                            f"schema:\n{exc}\n\nReply again with only the corrected JSON."
                        ),
                    },
                ]
        raise LLMOutputError(
            f"Model output did not match {schema.__name__} after {attempts} attempts: {last_error}"
        )
