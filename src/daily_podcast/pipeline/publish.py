"""Stage 6 — publish: master the episode, write the show notes and the feed metadata.

``episode.json`` is what the podcast feed (the Cloudflare Worker) reads from R2: the title, the
listener-facing notes and the real duration of the mastered audio. Upload to Google Drive will
plug in here once the Drive connector is enabled in Aixy.
"""

from __future__ import annotations

import logging
import math
import shutil
import tempfile
from datetime import date
from pathlib import Path
from typing import Any

from daily_podcast.config import Settings
from daily_podcast.errors import PodcastError
from daily_podcast.models import AudioManifest, Script, Selection, Story
from daily_podcast.skill import ProductionSkill
from daily_podcast.textutil import spanish_date

log = logging.getLogger(__name__)

INTRO_SECONDS = 4.1
INTRO_BED_MIN_MS = 6000
INTRO_SOLO_MS = 2300
INTRO_TAIL_MS = 4500
INTRO_DUCK_FADE_MS = 450
INTRO_DUCK_DB = -17.0
INTRO_TARGET_DBFS = -16.0
GAP_MS = 350


class MasteringError(PodcastError):
    """The episode audio could not be assembled."""


def _trim_silence(segment: Any, *, silence_thresh: float = -45.0, pad_ms: int = 25) -> Any:
    from pydub.silence import detect_leading_silence

    lead = detect_leading_silence(segment, silence_threshold=silence_thresh)
    trail = detect_leading_silence(segment.reverse(), silence_threshold=silence_thresh)
    start = max(0, lead - pad_ms)
    end = max(start + 1, len(segment) - max(0, trail - pad_ms))
    return segment[start:end]


def _mix_intro(intro_segment: Any, speech: Any, audio_segment_cls: Any) -> Any:
    if len(intro_segment) < INTRO_BED_MIN_MS or len(speech) == 0:
        return intro_segment[: int(INTRO_SECONDS * 1000)] + speech

    total_bed_ms = min(len(intro_segment), INTRO_SOLO_MS + INTRO_TAIL_MS)
    bed = intro_segment[:total_bed_ms]
    if math.isfinite(bed.dBFS):
        bed = bed.apply_gain(INTRO_TARGET_DBFS - bed.dBFS)

    solo_part = bed[:INTRO_SOLO_MS]
    under_part = bed[INTRO_SOLO_MS:]
    if len(under_part) > INTRO_DUCK_FADE_MS:
        ramp = under_part[:INTRO_DUCK_FADE_MS].fade(
            to_gain=INTRO_DUCK_DB, start=0, duration=INTRO_DUCK_FADE_MS
        )
        fade_len = min(2000, max(300, len(under_part) - INTRO_DUCK_FADE_MS))
        rest = under_part[INTRO_DUCK_FADE_MS:].apply_gain(INTRO_DUCK_DB).fade_out(fade_len)
        bed_shaped = solo_part + ramp + rest
    else:
        bed_shaped = solo_part + under_part.apply_gain(INTRO_DUCK_DB).fade_out(len(under_part))

    canvas_ms = max(len(bed_shaped), INTRO_SOLO_MS + len(speech))
    canvas = audio_segment_cls.silent(
        duration=canvas_ms,
        frame_rate=max(bed_shaped.frame_rate, speech.frame_rate),
    ).set_channels(max(bed_shaped.channels, speech.channels))
    return canvas.overlay(bed_shaped, position=0).overlay(speech, position=INTRO_SOLO_MS)


def master_episode(
    manifest: AudioManifest, *, audio_dir: Path, target: Path, intro: Path | None
) -> Path:
    if shutil.which("ffmpeg") is None:
        raise MasteringError("ffmpeg is required to assemble the episode (brew install ffmpeg)")
    from pydub import AudioSegment  # imported lazily: pydub warns at import without ffmpeg

    speech = AudioSegment.empty()
    default_gap = AudioSegment.silent(duration=GAP_MS)
    for chunk in sorted(manifest.chunks, key=lambda c: c.index):
        clip = AudioSegment.from_file(audio_dir / chunk.file)
        if chunk.gap_ms is not None:
            clip = _trim_silence(clip)
            speech += clip + AudioSegment.silent(duration=chunk.gap_ms)
        else:
            speech += clip + default_gap

    if intro is not None and intro.is_file():
        episode = _mix_intro(AudioSegment.from_file(intro), speech, AudioSegment)
    else:
        if intro is not None:
            log.warning("Intro jingle %s not found: publishing the episode without it", intro)
        episode = speech
    with tempfile.NamedTemporaryFile(
        dir=target.parent, prefix=f".{target.stem}.", suffix=".mp3", delete=False
    ) as temporary_file:
        temporary = Path(temporary_file.name)
    try:
        episode.export(temporary, format="mp3", bitrate="192k", tags={"title": target.stem})
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)
    return target


def _story_line(story: Story) -> str:
    article, category = story.article, story.classification.category
    return f"- [{article.title}]({article.url}) · {article.source} · {category.label_es}"


def show_notes(
    script: Script,
    selection: Selection,
    *,
    day: date,
    settings: Settings,
    instructions: ProductionSkill,
) -> str:
    """Render listener-facing presentation exclusively from the remote publish reference."""
    return instructions.publish(
        title=script.title,
        show_name=instructions.show_name(settings.show_name),
        today=spanish_date(day),
        stories="\n".join(_story_line(story) for story in selection.stories),
        good_news=_story_line(selection.good_news) if selection.good_news else "",
    )


def audio_seconds(episode: Path) -> int | None:
    """Duration of the mastered episode from ffprobe, or None if it cannot be read.

    A feed without ``itunes:duration`` is still valid, so this must not fail the stage. ffprobe
    reads the header instead of decoding the whole file, which matters in a 1 GiB container.
    """
    from pydub.utils import mediainfo  # imported lazily: pydub warns at import without ffmpeg

    try:
        return round(float(mediainfo(str(episode))["duration"]))
    except (OSError, KeyError, ValueError) as exc:
        log.warning("Cannot read the duration of %s (%s): the feed will omit it", episode, exc)
        return None


def episode_meta(
    script: Script, notes: str, *, day: date, duration_seconds: int | None
) -> dict[str, Any]:
    """The feed entry for one episode. ``description`` is the remote publish template's output."""
    lines = notes.strip().splitlines()
    if lines and lines[0].strip() == f"# {script.title}":
        # Podcast apps already show the title above the description.
        lines = lines[1:]
    return {
        "date": day.isoformat(),
        "title": script.title,
        "description": "\n".join(lines).strip(),
        "duration_seconds": duration_seconds,
    }
