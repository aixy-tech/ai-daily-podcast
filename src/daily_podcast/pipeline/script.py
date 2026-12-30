"""Stage 4 — script: write the episode to be read aloud, with audio tags."""

from __future__ import annotations

import json
from datetime import date

from daily_podcast.aixy import AixyLLM
from daily_podcast.config import Settings
from daily_podcast.models import DialogueScript, Script, ScriptSegment, Selection, Story
from daily_podcast.skill import ProductionSkill
from daily_podcast.textutil import episode_title, sanitize_for_tts, spanish_date

WORDS_PER_STORY = 110
WORDS_OVERHEAD = 160
# The cap only bounds the answer (about 2,700 tokens for ten stories), it never forces one that
# long. The rest is room for a routing target that thinks before it answers: 'ergo' needs 18,000
# to 21,000 tokens, so 8,000 (2026-12-16) and 16,000 (12-17, 12-18) ran out without a script.
SCRIPT_MAX_TOKENS = 32_000


def _story_payload(story: Story) -> dict[str, object]:
    return {
        "category": story.classification.category.label_es,
        "sentiment": story.classification.sentiment.value,
        "url": story.article.url,
        "title": story.article.title,
        "summary": story.article.summary,
        "key_facts": story.article.key_facts,
    }


def build_brief(selection: Selection, day: date, *, dialogue: bool = False) -> str:
    brief: dict[str, object] = {
        "date": spanish_date(day),
        "stories": [_story_payload(story) for story in selection.stories],
    }
    if selection.good_news:
        brief["good_news"] = _story_payload(selection.good_news)
    if dialogue:
        brief["format"] = "two_host_dialogue"
        brief["speakers"] = ["host", "cohost"]
    return json.dumps(brief, ensure_ascii=False, indent=2)


def clean_script(script: Script) -> Script:
    """Strip anything a speech engine would read aloud instead of performing (SSML, Markdown)."""
    segments = [
        ScriptSegment(
            kind=s.kind,
            text=sanitize_for_tts(s.text),
            story_url=s.story_url,
            speaker=s.speaker,
        )
        for s in script.segments
        if s.text.strip()
    ]
    return Script(title=script.title.strip(), segments=segments)


async def write_script(
    llm: AixyLLM,
    selection: Selection,
    *,
    day: date,
    settings: Settings,
    instructions: ProductionSkill,
    dialogue: bool = False,
) -> Script:
    story_count = len(selection.stories) + (1 if selection.good_news else 0)
    system = instructions.prompt(
        "script",
        show_name=instructions.show_name(settings.show_name),
        today=spanish_date(day),
        segment_chars=min(settings.tts_chunk_chars, 1500),
        target_words=WORDS_OVERHEAD + WORDS_PER_STORY * story_count,
    )
    user = build_brief(selection, day, dialogue=dialogue)
    if dialogue:
        raw = await llm.complete_json(
            system=system,
            user=user,
            schema=DialogueScript,
            max_tokens=SCRIPT_MAX_TOKENS,
            # A target that reasons in depth needs two to five minutes for the script, more than
            # the route waits for a response to start.
            stream=True,
        )
        script = Script(
            title=raw.title,
            segments=[
                ScriptSegment(
                    kind=s.kind,
                    text=s.text,
                    story_url=s.story_url,
                    speaker=s.speaker,
                )
                for s in raw.segments
            ],
        )
    else:
        script = await llm.complete_json(
            system=system,
            user=user,
            schema=Script,
            max_tokens=SCRIPT_MAX_TOKENS,
            stream=True,
        )
    # Titles are always "Hoy es <weekday> <day> de <month>": the date decides, not the model.
    return clean_script(script).model_copy(update={"title": episode_title(day)})
