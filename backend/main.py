from __future__ import annotations

import logging
import os
import re
import shutil
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import AliasChoices, BaseModel, Field

from summarizer import SummarizerError, get_opencode_bin, summarize_transcript
from transcriber import (
    TranscriptionError,
    get_model_name,
    transcribe_audio,
    validate_model_name,
)

load_dotenv(dotenv_path=Path(__file__).with_name(".env"))

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
logger = logging.getLogger("zoom_notulensi")

DEFAULT_MAX_AUDIO_MB = 100.0
UPLOAD_CHUNK_SIZE = 1024 * 1024
TEMP_FILE_PREFIX = "zoom-notulensi-upload-"


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        return int(raw)
    except ValueError:
        logger.warning("Nilai %s tidak valid (%r), memakai default %s", name, raw, default)
        return default


def _max_upload_bytes() -> int:
    raw = os.getenv("MAX_AUDIO_MB")
    try:
        max_mb = float(raw) if raw is not None and raw.strip() else DEFAULT_MAX_AUDIO_MB
    except ValueError:
        logger.warning("Nilai MAX_AUDIO_MB tidak valid (%r), memakai default 100", raw)
        max_mb = DEFAULT_MAX_AUDIO_MB
    if max_mb <= 0:
        max_mb = DEFAULT_MAX_AUDIO_MB
    return int(max_mb * 1024 * 1024)


def _get_temp_dir() -> Path:
    raw = os.getenv("TEMP_DIR", "./tmp/audio").strip() or "./tmp/audio"
    temp_dir = Path(raw).expanduser()
    if not temp_dir.is_absolute():
        temp_dir = Path(__file__).resolve().parent / temp_dir
    temp_dir.mkdir(parents=True, exist_ok=True)
    return temp_dir


def _cleanup_stale_temp_files() -> None:
    try:
        temp_dir = _get_temp_dir()
    except OSError as exc:
        logger.warning("Direktori temp tidak dapat disiapkan: %s", exc)
        return

    for entry in temp_dir.glob(f"{TEMP_FILE_PREFIX}*"):
        if not entry.is_file():
            continue
        try:
            entry.unlink(missing_ok=True)
        except OSError:
            logger.warning("Gagal menghapus file temp lama: %s", entry)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    _cleanup_stale_temp_files()
    yield


def _cors_origins() -> list[str]:
    raw = os.getenv("CORS_ORIGINS", "http://localhost:5173")
    return [origin.strip() for origin in raw.split(",") if origin.strip()]


def _cors_origin_regex() -> str:
    raw = os.getenv("CORS_ORIGIN_REGEX", r"^chrome-extension://.*$").strip()
    return raw or r"^chrome-extension://.*$"


app = FastAPI(
    title=os.getenv("APP_NAME", "Zoom Notulensi API"),
    version="1.0.0",
    description="API lokal untuk transkripsi audio rapat Zoom dan penyusunan notulensi.",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins(),
    allow_origin_regex=_cors_origin_regex(),
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


class SummarizeRequest(BaseModel):
    transcript: str = Field(
        ...,
        min_length=1,
        validation_alias=AliasChoices("transcript", "text"),
        description="Transkrip lengkap rapat dalam bentuk teks.",
    )


class SummarizeResponse(BaseModel):
    markdown: str
    engine: str


class HealthResponse(BaseModel):
    status: str
    whisper_model: str
    opencode_available: bool
    opencode_bin: str


def _safe_suffix(filename: str | None) -> str:
    suffix = Path(filename or "").suffix.lower()
    if re.fullmatch(r"\.[a-z0-9]{1,10}", suffix):
        return suffix
    return ".audio"


def _save_upload(upload: UploadFile) -> Path:
    try:
        temp_dir = _get_temp_dir()
    except OSError as exc:
        raise HTTPException(
            status_code=500,
            detail="Direktori temp tidak dapat dibuat.",
        ) from exc

    fd, temp_name = tempfile.mkstemp(
        prefix=TEMP_FILE_PREFIX,
        suffix=_safe_suffix(upload.filename),
        dir=str(temp_dir),
    )
    os.close(fd)
    destination = Path(temp_name)
    max_bytes = _max_upload_bytes()
    total = 0

    try:
        with destination.open("wb") as buffer:
            while True:
                chunk = upload.file.read(UPLOAD_CHUNK_SIZE)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise HTTPException(
                        status_code=413,
                        detail=(
                            "Ukuran audio melebihi batas "
                            f"{max_bytes // (1024 * 1024)} MB."
                        ),
                    )
                buffer.write(chunk)

        if total == 0:
            raise HTTPException(status_code=400, detail="File audio kosong.")

        return destination
    except Exception:
        destination.unlink(missing_ok=True)
        raise


@app.get("/health", response_model=HealthResponse)
def health() -> HealthResponse:
    opencode_bin = get_opencode_bin()
    opencode_path = shutil.which(opencode_bin)
    opencode_available = opencode_path is not None
    return HealthResponse(
        status="ok" if opencode_available else "degraded",
        whisper_model=get_model_name(),
        opencode_available=opencode_available,
        opencode_bin=opencode_bin,
    )


@app.post("/transcribe")
def transcribe_endpoint(
    file: UploadFile = File(
        ...,
        description="Chunk audio rapat (webm, ogg, wav, mp3, m4a, dan format lain yang didukung ffmpeg).",
    ),
    language: str | None = Form(
        default=None,
        description="Kode bahasa transkripsi: 'id' atau 'en'. Kosongkan untuk memakai WHISPER_LANGUAGE.",
    ),
    model: str | None = Form(
        default=None,
        description=(
            "Opsional: model Whisper untuk request ini (mis. tiny, base, small). "
            "Kosongkan untuk memakai WHISPER_MODEL."
        ),
    ),
) -> dict[str, Any]:
    upload_path: Path | None = None
    try:
        selected_language: str | None = None
        if language is not None and language.strip():
            selected_language = language.strip().lower()
            if selected_language not in {"id", "en"}:
                raise HTTPException(
                    status_code=422,
                    detail="Bahasa tidak didukung. Gunakan 'id' atau 'en'.",
                )

        selected_model: str | None = None
        if model is not None and model.strip():
            try:
                selected_model = validate_model_name(model)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc

        upload_path = _save_upload(file)

        try:
            result = transcribe_audio(
                upload_path,
                language=selected_language,
                model_name=selected_model,
            )
        except TranscriptionError as exc:
            logger.error("Transkripsi gagal: %s", exc)
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        except Exception as exc:
            logger.exception("Kesalahan tak terduga saat transkripsi")
            raise HTTPException(
                status_code=500,
                detail="Terjadi kesalahan internal saat transkripsi.",
            ) from exc

        logger.info(
            "Transkripsi selesai: %d segmen, language=%s, model=%s",
            len(result.get("segments", [])),
            result.get("language"),
            result.get("model"),
        )
        return result
    finally:
        if upload_path is not None:
            try:
                upload_path.unlink(missing_ok=True)
            except OSError:
                logger.warning("Gagal menghapus file upload sementara: %s", upload_path)
        try:
            file.file.close()
        except Exception:
            pass


@app.post("/summarize", response_model=SummarizeResponse)
def summarize_endpoint(body: SummarizeRequest) -> SummarizeResponse:
    transcript = body.transcript.strip()
    if not transcript:
        raise HTTPException(
            status_code=422,
            detail="Transkrip tidak boleh hanya berisi spasi.",
        )

    try:
        markdown = summarize_transcript(transcript)
    except SummarizerError as exc:
        logger.error("Penyusunan notulensi gagal: %s", exc)
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Kesalahan tak terduga saat menyusun notulensi")
        raise HTTPException(
            status_code=500,
            detail="Terjadi kesalahan internal saat menyusun notulensi.",
        ) from exc

    logger.info("Notulensi selesai dibuat dengan OpenCode CLI")
    return SummarizeResponse(markdown=markdown, engine="opencode")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "main:app",
        host=os.getenv("APP_HOST", "127.0.0.1"),
        port=_env_int("APP_PORT", 8000),
        log_level=os.getenv("LOG_LEVEL", "info").lower(),
        reload=False,
    )
