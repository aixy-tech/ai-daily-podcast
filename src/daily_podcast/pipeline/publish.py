"""Stage 6 — publish: master the episode, write the show notes and the feed metadata.

``episode.json`` is what the podcast feed (the Cloudflare Worker) reads from R2: the title, the
listener-facing notes and the real duration of the mastered audio. Upload to Google Drive will
plug in here once the Drive connector is enabled in Aixy.
"""

from __future__ import annotations

import logging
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


def master_episode(
    manifest: AudioManifest, *, audio_dir: Path, target: Path, intro: Path | None
) -> Path:
    if shutil.which("ffmpeg") is None:
        raise MasteringError("ffmpeg is required to assemble the episode (brew install ffmpeg)")
    from pydub import AudioSegment  # imported lazily: pydub warns at import without ffmpeg

    episode = AudioSegment.empty()
    if intro is not None and intro.is_file():
        episode += AudioSegment.from_file(intro)[: int(INTRO_SECONDS * 1000)]
    elif intro is not None:
        log.warning("Intro jingle %s not found: publishing the episode without it", intro)
    default_gap = AudioSegment.silent(duration=GAP_MS)
    for chunk in sorted(manifest.chunks, key=lambda c: c.index):
        clip = AudioSegment.from_file(audio_dir / chunk.file)
        if chunk.gap_ms is not None:
            clip = _trim_silence(clip)
            episode += clip + AudioSegment.silent(duration=chunk.gap_ms)
        else:
            episode += clip + default_gap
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
