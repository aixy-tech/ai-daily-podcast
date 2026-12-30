from __future__ import annotations

from datetime import date
from types import SimpleNamespace

from daily_podcast.config import Settings
from daily_podcast.models import Script, ScriptSegment
from daily_podcast.pipeline.script import write_script
from daily_podcast.skill import ProductionSkill
from tests.skill_fixtures import ROOT_INSTRUCTIONS, SHOW_PATH, SKILL_NAME, SkillDocuments
from tests.test_select import _lineup

DAY = date(2026, 11, 20)


class ScriptLLM:
    def __init__(self) -> None:
        self.system = ""
        self.max_tokens: int | None = None
        self.stream = False
        self.model = "test"
        self.usage = SimpleNamespace(as_dict=lambda: {})

    async def complete_json(
        self, *, system, user, schema, attempts=2, max_tokens=None, stream=False
    ):
        self.system = system
        self.max_tokens = max_tokens
        self.stream = stream
        return Script(title="Remote title", segments=[ScriptSegment(kind="intro", text="Hola")])


async def test_script_intro_direction_and_default_show_name_come_from_the_remote_skill():
    tools = SkillDocuments(
        overrides={
            SHOW_PATH: '{"name": "Señal Remota"}',
            "references/script.md": (
                "REMOTE INTRO CONTRACT: open only with 'Arranque remoto para $show_name'. "
                "Date $today; $segment_chars chars; $target_words words."
            ),
        }
    )
    instructions = await ProductionSkill.load(tools, SKILL_NAME)
    selection, _ = _lineup()
    llm = ScriptLLM()

    await write_script(llm, selection, day=DAY, settings=Settings(), instructions=instructions)

    assert ROOT_INSTRUCTIONS in llm.system
    assert "REMOTE INTRO CONTRACT" in llm.system
    assert "Arranque remoto para Señal Remota" in llm.system
    assert "AI Daily Podcast" not in llm.system


async def test_script_budget_leaves_a_reasoning_target_room_to_think_before_it_answers():
    """The route settles on a reasoning target ('ergo') that thinks for about 18,000 tokens before
    it writes the 2,700-token script. 8,000 (2026-12-16) and 16,000 (2026-12-17 and 12-18) ran
    out; 32,000 answered."""
    tools = SkillDocuments()
    instructions = await ProductionSkill.load(tools, SKILL_NAME)
    selection, _ = _lineup()
    llm = ScriptLLM()

    await write_script(llm, selection, day=DAY, settings=Settings(), instructions=instructions)

    assert llm.max_tokens is not None
    assert llm.max_tokens >= 32_000
    # Thinking that long outlasts the route's response timeout unless the answer is streamed.
    assert llm.stream


async def test_the_episode_title_comes_from_the_date_not_from_the_model():
    """On 2026-12-16 the model titled the episode after its lead story. The show's titles are
    always 'Hoy es <weekday> <day> de <month>', like every episode before it."""
    instructions = await ProductionSkill.load(SkillDocuments(), SKILL_NAME)
    selection, _ = _lineup()

    script = await write_script(
        ScriptLLM(),
        selection,
        day=date(2026, 12, 16),
        settings=Settings(),
        instructions=instructions,
    )

    assert script.title == "Hoy es Miércoles 16 de Diciembre"


def test_script_brief_omits_news_outlet_names():
    from daily_podcast.pipeline.script import build_brief

    selection, _ = _lineup()
    brief = build_brief(selection, DAY)

    assert '"source"' not in brief
    assert "Test" not in brief


async def test_dialogue_script_uses_dialogue_schema_and_preserves_speakers():
    from daily_podcast.models import DialogueScript, DialogueSegment

    class DialogueLLM:
        def __init__(self) -> None:
            self.schema = None
            self.user = ""

        async def complete_json(
            self, *, system, user, schema, attempts=2, max_tokens=None, stream=False
        ):
            self.schema = schema
            self.user = user
            return DialogueScript(
                title="Ignored",
                segments=[
                    DialogueSegment(speaker="host", kind="intro", text="Hola, esto es Bitácora."),
                    DialogueSegment(
                        speaker="cohost",
                        kind="story",
                        text="**Noticia** en diálogo.",
                        story_url="https://x/1",
                    ),
                ],
            )

    instructions = await ProductionSkill.load(SkillDocuments(), SKILL_NAME)
    selection, _ = _lineup()
    llm = DialogueLLM()

    script = await write_script(
        llm,
        selection,
        day=date(2026, 12, 30),
        settings=Settings(),
        instructions=instructions,
        dialogue=True,
    )

    assert llm.schema is DialogueScript
    assert '"two_host_dialogue"' in llm.user
    assert script.title == "Hoy es Miércoles 30 de Diciembre"
    assert [(s.speaker, s.text) for s in script.segments] == [
        ("host", "Hola, esto es Bitácora."),
        ("cohost", "Noticia en diálogo."),
    ]
    assert "[host] Hola, esto es Bitácora." in script.as_text()
    assert "[cohost] Noticia en diálogo." in script.as_text()
