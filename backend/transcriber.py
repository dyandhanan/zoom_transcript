from __future__ import annotations

import logging
import os
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

DEFAULT_WHISPER_MODEL = "small"
DEFAULT_WHISPER_LANGUAGE = "id"
FFMPEG_TIMEOUT_SECONDS = 300

_model: Any | None = None
_model_lock = threading.Lock()
_transcribe_lock = threading.Lock()


class TranscriptionError(RuntimeError):
    """Kesalahan saat konversi audio atau transkripsi."""


def get_model_name() -> str:
    value = os.getenv("WHISPER_MODEL", DEFAULT_WHISPER_MODEL).strip()
    return value or DEFAULT_WHISPER_MODEL


def _get_model() -> Any:
    global _model
    if _model is None:
        with _model_lock:
            if _model is None:
                model_name = get_model_name()
                try:
                    from faster_whisper import WhisperModel

                    logger.info("Memuat model faster-whisper '%s' (cpu/int8)", model_name)
                    _model = WhisperModel(
                        model_name,
                        device="cpu",
                        compute_type="int8",
                        cpu_threads=os.cpu_count() or 4,
                    )
                except Exception as exc:
                    raise TranscriptionError(
                        f"Gagal memuat model Whisper '{model_name}': {exc}"
                    ) from exc
    return _model


def _resolve_language(language: str | None) -> str | None:
    value = language if language is not None else os.getenv(
        "WHISPER_LANGUAGE", DEFAULT_WHISPER_LANGUAGE
    )
    value = (value or "").strip()
    if not value or value.lower() == "auto":
        return None
    return value


def format_timestamp(seconds: float) -> str:
    total_ms = max(0, int(round(float(seconds) * 1000)))
    hours, remainder = divmod(total_ms, 3_600_000)
    minutes, remainder = divmod(remainder, 60_000)
    secs, millis = divmod(remainder, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}.{millis:03d}"


def _resolve_ffmpeg_binary() -> str:
    configured = os.getenv("FFMPEG_BINARY", "ffmpeg").strip() or "ffmpeg"
    if Path(configured).is_file() or shutil.which(configured):
        return configured
    try:
        import imageio_ffmpeg

        bundled = imageio_ffmpeg.get_ffmpeg_exe()
        if bundled and Path(bundled).is_file():
            return bundled
    except Exception:
        pass
    return configured


def convert_to_wav(input_path: str | Path, output_path: str | Path) -> Path:
    """Konversi audio apa pun ke WAV mono 16 kHz memakai ffmpeg."""
    source = Path(input_path)
    destination = Path(output_path)

    if not source.is_file():
        raise TranscriptionError(f"File audio tidak ditemukan: {source}")

    ffmpeg_binary = _resolve_ffmpeg_binary()
    command = [
        ffmpeg_binary,
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-y",
        "-i",
        str(source),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        "-f",
        "wav",
        str(destination),
    ]

    try:
        completed = subprocess.run(
            command,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=FFMPEG_TIMEOUT_SECONDS,
            check=False,
        )
    except FileNotFoundError as exc:
        destination.unlink(missing_ok=True)
        raise TranscriptionError(
            f"ffmpeg tidak ditemukan ('{ffmpeg_binary}'). "
            "Instal ffmpeg atau atur FFMPEG_BINARY ke path executable-nya."
        ) from exc
    except subprocess.TimeoutExpired as exc:
        destination.unlink(missing_ok=True)
        raise TranscriptionError(
            f"Konversi audio dengan ffmpeg melebihi batas {FFMPEG_TIMEOUT_SECONDS} detik."
        ) from exc
    except OSError as exc:
        destination.unlink(missing_ok=True)
        raise TranscriptionError(f"Gagal menjalankan ffmpeg: {exc}") from exc

    if completed.returncode != 0:
        destination.unlink(missing_ok=True)
        error_lines = (completed.stderr or "").strip().splitlines()
        detail = error_lines[-1] if error_lines else f"exit code {completed.returncode}"
        raise TranscriptionError(f"Konversi audio dengan ffmpeg gagal: {detail}")

    if not destination.is_file() or destination.stat().st_size == 0:
        destination.unlink(missing_ok=True)
        raise TranscriptionError("ffmpeg tidak menghasilkan file WAV yang valid.")

    return destination


def transcribe_audio(
    audio_path: str | Path,
    language: str | None = None,
) -> dict[str, Any]:
    """Konversi audio ke WAV 16 kHz mono lalu transkripsikan dengan faster-whisper."""
    source = Path(audio_path)
    if not source.is_file():
        raise TranscriptionError(f"File audio tidak ditemukan: {source}")
    if source.stat().st_size == 0:
        raise TranscriptionError("File audio kosong.")

    fd, temp_name = tempfile.mkstemp(prefix="zoom-notulensi-", suffix=".wav")
    os.close(fd)
    wav_path = Path(temp_name)

    try:
        convert_to_wav(source, wav_path)
        model = _get_model()
        requested_language = _resolve_language(language)

        with _transcribe_lock:
            raw_segments, info = model.transcribe(
                str(wav_path),
                language=requested_language,
                beam_size=1,
                vad_filter=True,
                condition_on_previous_text=False,
            )

            segments: list[dict[str, Any]] = []
            text_parts: list[str] = []
            for segment in raw_segments:
                text = (segment.text or "").strip()
                if not text:
                    continue
                start = round(float(segment.start), 2)
                end = round(float(segment.end), 2)
                segments.append(
                    {
                        "start": start,
                        "end": end,
                        "timestamp": (
                            f"{format_timestamp(segment.start)} --> "
                            f"{format_timestamp(segment.end)}"
                        ),
                        "text": text,
                    }
                )
                text_parts.append(text)

        full_text = " ".join(text_parts).strip()
        language_probability = getattr(info, "language_probability", None)
        duration = getattr(info, "duration", None)

        return {
            "text": full_text,
            "segments": segments,
            "language": getattr(info, "language", None),
            "language_probability": (
                round(float(language_probability), 4)
                if language_probability is not None
                else None
            ),
            "duration": round(float(duration), 2) if duration is not None else None,
        }
    except TranscriptionError:
        raise
    except Exception as exc:
        logger.exception("Transkripsi audio gagal")
        raise TranscriptionError(f"Gagal mentranskripsi audio: {exc}") from exc
    finally:
        try:
            wav_path.unlink(missing_ok=True)
        except OSError:
            logger.warning("Gagal menghapus file WAV sementara: %s", wav_path)
