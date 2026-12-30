from __future__ import annotations

import importlib.util
import shutil
from datetime import date
from pathlib import Path

import pytest

from daily_podcast.config import Settings
from daily_podcast.models import AudioChunk, AudioManifest, Script, ScriptSegment, Selection
from daily_podcast.pipeline.publish import audio_seconds, episode_meta, master_episode, show_notes
from daily_podcast.skill import ProductionSkill
from tests.skill_fixtures import (
    PUBLISH_PATH,
    ROOT_INSTRUCTIONS,
    SHOW_PATH,
    SKILL_NAME,
    SkillDocuments,
)
from tests.test_select import story

DAY = date(2026, 11, 20)


async def test_show_notes_use_only_the_remote_publish_template_and_remote_show_name():
    instructions = await ProductionSkill.load(
        SkillDocuments(
            overrides={
                SHOW_PATH: '{"name": "Bitácora Remota"}',
                PUBLISH_PATH: (
                    "REMOTE PRESENTATION\n$title\n$show_name\n$today\n$stories\n$good_news"
                ),
            }
        ),
        SKILL_NAME,
    )
    selected = story("Noticia remota", url="https://example.com/remote")
    script = Script(title="Título remoto", segments=[ScriptSegment(kind="intro", text="Hola")])

    notes = show_notes(
        script,
        Selection(stories=[selected]),
        day=DAY,
        settings=Settings(),
        instructions=instructions,
    )

    assert notes.startswith("REMOTE PRESENTATION\nTítulo remoto\nBitácora Remota\n")
    assert "[Noticia remota](https://example.com/remote)" in notes
    assert ROOT_INSTRUCTIONS not in notes
    assert "Episodio producido" not in notes
    assert "Aixy" not in notes


def test_there_is_no_local_prompt_package_to_fall_back_to():
    assert importlib.util.find_spec("daily_podcast.prompts") is None


def test_interrupted_export_is_not_reusable_and_the_next_mastering_succeeds(tmp_path, monkeypatch):
    from pydub import AudioSegment

    monkeypatch.setattr("daily_podcast.pipeline.publish.shutil.which", lambda name: "/ffmpeg")
    target = tmp_path / "episode.mp3"
    manifest = AudioManifest(action="acme.generate_speech", chunks=[])

    def interrupted_export(self, out_f, **kwargs):
        Path(out_f).write_bytes(b"partial episode")
        raise RuntimeError("export interrupted")

    monkeypatch.setattr(AudioSegment, "export", interrupted_export)
    with pytest.raises(RuntimeError, match="export interrupted"):
        master_episode(manifest, audio_dir=tmp_path, target=target, intro=None)

    assert not target.exists()
    assert list(tmp_path.iterdir()) == []

    exported_paths = []

    def successful_export(self, out_f, **kwargs):
        path = Path(out_f)
        exported_paths.append(path)
        path.write_bytes(b"complete episode")

    monkeypatch.setattr(AudioSegment, "export", successful_export)
    assert master_episode(manifest, audio_dir=tmp_path, target=target, intro=None) == target

    assert target.read_bytes() == b"complete episode"
    assert len(exported_paths) == 1
    assert exported_paths[0].parent == target.parent
    assert exported_paths[0] != target
    assert exported_paths[0].suffix == ".mp3"
    assert list(tmp_path.iterdir()) == [target]


def test_failed_remastering_preserves_a_valid_existing_episode(tmp_path, monkeypatch):
    from pydub import AudioSegment

    monkeypatch.setattr("daily_podcast.pipeline.publish.shutil.which", lambda name: "/ffmpeg")
    target = tmp_path / "episode.mp3"
    target.write_bytes(b"known-good episode")
    manifest = AudioManifest(action="acme.generate_speech", chunks=[])

    def interrupted_export(self, out_f, **kwargs):
        Path(out_f).write_bytes(b"partial replacement")
        raise RuntimeError("export interrupted")

    monkeypatch.setattr(AudioSegment, "export", interrupted_export)
    with pytest.raises(RuntimeError, match="export interrupted"):
        master_episode(manifest, audio_dir=tmp_path, target=target, intro=None)

    assert target.read_bytes() == b"known-good episode"
    assert list(tmp_path.iterdir()) == [target]


def test_episode_meta_drops_the_title_line_the_apps_already_show():
    script = Script(title="Un título", segments=[ScriptSegment(kind="intro", text="Hola")])
    notes = "# Un título\n\n**Bitácora** · hoy\n\n## Noticias\n\n- [A](https://a.example)\n"

    meta = episode_meta(script, notes, day=DAY, duration_seconds=421)

    assert meta == {
        "date": "2026-11-20",
        "title": "Un título",
        "description": "**Bitácora** · hoy\n\n## Noticias\n\n- [A](https://a.example)",
        "duration_seconds": 421,
    }


def test_episode_meta_keeps_notes_whose_first_line_is_not_the_title():
    script = Script(title="Un título", segments=[ScriptSegment(kind="intro", text="Hola")])

    meta = episode_meta(script, "Notas de otro formato", day=DAY, duration_seconds=None)

    assert meta["description"] == "Notas de otro formato"
    assert meta["duration_seconds"] is None


def test_audio_seconds_tolerates_a_broken_or_missing_file(tmp_path):
    broken = tmp_path / "broken.mp3"
    broken.write_bytes(b"not audio")

    assert audio_seconds(broken) is None
    assert audio_seconds(tmp_path / "missing.mp3") is None


@pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
    reason="needs ffmpeg and ffprobe, which the CI runner does not install",
)
def test_audio_seconds_reads_a_real_mp3(tmp_path):
    from pydub import AudioSegment

    good = tmp_path / "good.mp3"
    AudioSegment.silent(duration=2500).export(good, format="mp3")

    assert audio_seconds(good) in (2, 3)  # 2.5 s plus the encoder's padding


@pytest.mark.skipif(
    shutil.which("ffmpeg") is None,
    reason="needs ffmpeg, which the CI runner does not install",
)
def test_master_episode_trims_turn_silence_and_uses_chunk_gaps(tmp_path):
    from pydub import AudioSegment
    from pydub.generators import Sine

    tone = Sine(440).to_audio_segment(duration=200).apply_gain(-10)
    padded = AudioSegment.silent(duration=250) + tone + AudioSegment.silent(duration=250)
    part1 = tmp_path / "p1.mp3"
    part2 = tmp_path / "p2.mp3"
    padded.export(part1, format="mp3")
    padded.export(part2, format="mp3")

    manifest = AudioManifest(
        action="acme.generate_speech",
        chunks=[
            AudioChunk(index=1, file="p1.mp3", characters=10, speaker="host", gap_ms=100),
            AudioChunk(index=2, file="p2.mp3", characters=10, speaker="cohost", gap_ms=100),
        ],
    )
    target = tmp_path / "episode.mp3"
    master_episode(manifest, audio_dir=tmp_path, target=target, intro=None)

    # Without trimming, 2 × 700ms + 2 × 100ms would be ~1600ms; trimmed is ~700ms.
    assert len(AudioSegment.from_file(target)) < 950


@pytest.mark.skipif(
    shutil.which("ffmpeg") is None,
    reason="needs ffmpeg, which the CI runner does not install",
)
def test_master_episode_ducks_radio_intro_bed_under_opening_speech(tmp_path):
    from pydub import AudioSegment
    from pydub.generators import Sine

    speech = Sine(440).to_audio_segment(duration=5000).apply_gain(-12)
    speech_file = tmp_path / "speech.mp3"
    speech.export(speech_file, format="mp3")

    intro = Path(__file__).parents[1] / "assets/intro.mp3"
    assert intro.is_file()
    assert len(AudioSegment.from_file(intro)) >= 6000

    manifest = AudioManifest(
        action="acme.generate_speech",
        chunks=[AudioChunk(index=1, file="speech.mp3", characters=20, speaker="host", gap_ms=350)],
    )
    target = tmp_path / "episode.mp3"
    master_episode(manifest, audio_dir=tmp_path, target=target, intro=intro)

    mixed = AudioSegment.from_file(target)
    # 2.3s solo intro + 5.0s speech + 0.35s tail (~7.65s), overlapping instead of 10s + 5s.
    assert 7200 <= len(mixed) <= 8200
    assert mixed.channels == 2
