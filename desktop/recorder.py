from __future__ import annotations

import io
import threading
import wave
from dataclasses import dataclass
from typing import Callable

import numpy as np

try:
    import soundcard as sc
except ImportError:  # pragma: no cover - ditangani dengan pesan jelas saat runtime
    sc = None  # type: ignore[assignment]


@dataclass(frozen=True)
class LoopbackDevice:
    id: str
    name: str
    channels: int
    is_default: bool = False


def _require_soundcard() -> None:
    if sc is None:
        raise RuntimeError(
            "Paket 'soundcard' belum terpasang. Jalankan: "
            "python -m pip install -r requirements.txt"
        )


def list_loopback_devices() -> list[LoopbackDevice]:
    """Daftar perangkat output yang bisa direkam lewat WASAPI loopback."""
    _require_soundcard()

    try:
        default_speaker = sc.default_speaker()
        default_id = str(default_speaker.id)
    except Exception:
        default_id = ""

    devices: list[LoopbackDevice] = []
    seen: set[str] = set()
    for microphone in sc.all_microphones(include_loopback=True):
        if not getattr(microphone, "isloopback", False):
            continue
        device_id = str(microphone.id)
        if device_id in seen:
            continue
        seen.add(device_id)
        channels = int(getattr(microphone, "channels", 2) or 2)
        devices.append(
            LoopbackDevice(
                id=device_id,
                name=str(microphone.name),
                channels=channels,
                is_default=device_id == default_id,
            )
        )

    devices.sort(key=lambda device: (not device.is_default, device.name.lower()))
    return devices


def list_input_devices() -> list[LoopbackDevice]:
    """Daftar mikrofon input (non-loopback) untuk digabung dengan audio Zoom."""
    _require_soundcard()

    try:
        default_mic = sc.default_microphone()
        default_id = str(default_mic.id)
    except Exception:
        default_id = ""

    devices: list[LoopbackDevice] = []
    seen: set[str] = set()
    for microphone in sc.all_microphones(include_loopback=False):
        if getattr(microphone, "isloopback", False):
            continue
        device_id = str(microphone.id)
        if device_id in seen:
            continue
        seen.add(device_id)
        channels = int(getattr(microphone, "channels", 1) or 1)
        devices.append(
            LoopbackDevice(
                id=device_id,
                name=str(microphone.name),
                channels=channels,
                is_default=device_id == default_id,
            )
        )

    devices.sort(key=lambda device: (not device.is_default, device.name.lower()))
    return devices


def encode_wav(samples: np.ndarray, samplerate: int) -> bytes:
    """Ubah sampel float32 soundcard menjadi WAV PCM 16-bit mono."""
    if samples is None or len(samples) == 0:
        return b""

    data = np.asarray(samples, dtype=np.float32)
    if data.ndim > 1:
        data = data.mean(axis=1)
    data = np.nan_to_num(data, nan=0.0, posinf=1.0, neginf=-1.0)
    pcm = np.clip(data, -1.0, 1.0)
    pcm16 = (pcm * 32767.0).astype("<i2")

    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)
        wav_file.setframerate(samplerate)
        wav_file.writeframes(pcm16.tobytes())
    return buffer.getvalue()


class LoopbackRecorder:
    """Merekam audio yang diputar ke speaker/headphone (WASAPI loopback)."""

    def __init__(
        self,
        device_id: str,
        samplerate: int = 48000,
        chunk_seconds: float = 10.0,
        block_seconds: float = 0.25,
        channels: int = 2,
    ) -> None:
        self.device_id = device_id
        self.samplerate = samplerate
        self.chunk_seconds = chunk_seconds
        self.block_seconds = block_seconds
        self.channels = 2 if channels >= 2 else 1

    def capture(
        self,
        stop_event: threading.Event,
        on_chunk: Callable[[bytes, int], None],
        on_started: Callable[[], None] | None = None,
    ) -> None:
        """
        Rekam sampai stop_event diset. Setiap ±chunk_seconds, panggil
        on_chunk(wav_bytes, chunk_index). Blok terakhir ikut dikirim saat stop.
        """
        _require_soundcard()

        try:
            microphone = sc.get_microphone(
                id=self.device_id,
                include_loopback=True,
            )
        except Exception as exc:
            raise RuntimeError(
                f"Perangkat loopback tidak dapat dibuka: {exc}"
            ) from exc

        block_frames = max(1, int(self.samplerate * self.block_seconds))
        chunk_frames = max(block_frames, int(self.samplerate * self.chunk_seconds))

        chunk_parts: list[np.ndarray] = []
        frames_in_chunk = 0
        chunk_index = 0

        try:
            with microphone.recorder(
                samplerate=self.samplerate,
                channels=self.channels,
            ) as recorder:
                if on_started is not None:
                    on_started()

                while not stop_event.is_set():
                    data = recorder.record(numframes=block_frames)
                    if data is None or len(data) == 0:
                        continue

                    chunk_parts.append(np.asarray(data, dtype=np.float32))
                    frames_in_chunk += len(data)

                    if frames_in_chunk >= chunk_frames:
                        combined = (
                            np.concatenate(chunk_parts, axis=0)
                            if len(chunk_parts) > 1
                            else chunk_parts[0]
                        )
                        chunk_index += 1
                        on_chunk(encode_wav(combined, self.samplerate), chunk_index)
                        chunk_parts = []
                        frames_in_chunk = 0

                if chunk_parts and frames_in_chunk > 0:
                    combined = (
                        np.concatenate(chunk_parts, axis=0)
                        if len(chunk_parts) > 1
                        else chunk_parts[0]
                    )
                    chunk_index += 1
                    on_chunk(encode_wav(combined, self.samplerate), chunk_index)
        except RuntimeError:
            raise
        except Exception as exc:
            raise RuntimeError(f"Gagal merekam audio loopback: {exc}") from exc


class MeetingRecorder:
    """Rekam audio Zoom Desktop (WASAPI loopback), opsional digabung mikrofon."""

    def __init__(
        self,
        loopback_id: str,
        microphone_id: str | None = None,
        samplerate: int = 48000,
        chunk_seconds: float = 10.0,
        block_seconds: float = 0.25,
        mic_gain: float = 1.0,
    ) -> None:
        self.loopback_id = loopback_id
        self.microphone_id = microphone_id or None
        self.samplerate = samplerate
        self.chunk_seconds = chunk_seconds
        self.block_seconds = block_seconds
        self.mic_gain = mic_gain

    def capture(
        self,
        stop_event: threading.Event,
        on_chunk: Callable[[bytes, int], None],
        on_started: Callable[[], None] | None = None,
    ) -> None:
        """
        Rekam sampai stop_event diset. Setiap ±chunk_seconds panggil
        on_chunk(wav_bytes, chunk_index); sisa blok terakhir ikut dikirim.
        """
        _require_soundcard()

        try:
            loopback = sc.get_microphone(
                id=self.loopback_id,
                include_loopback=True,
            )
        except Exception as exc:
            raise RuntimeError(
                f"Perangkat loopback tidak dapat dibuka: {exc}"
            ) from exc

        microphone = None
        if self.microphone_id:
            try:
                microphone = sc.get_microphone(
                    id=self.microphone_id,
                    include_loopback=False,
                )
            except Exception as exc:
                raise RuntimeError(
                    f"Mikrofon tidak dapat dibuka: {exc}"
                ) from exc

        block_frames = max(1, int(self.samplerate * self.block_seconds))
        chunk_frames = max(block_frames, int(self.samplerate * self.chunk_seconds))

        chunk_parts: list[np.ndarray] = []
        frames_in_chunk = 0
        chunk_index = 0

        def flush() -> None:
            nonlocal chunk_parts, frames_in_chunk, chunk_index
            if not chunk_parts or frames_in_chunk <= 0:
                return
            combined = (
                np.concatenate(chunk_parts, axis=0)
                if len(chunk_parts) > 1
                else chunk_parts[0]
            )
            chunk_index += 1
            on_chunk(encode_wav(combined, self.samplerate), chunk_index)
            chunk_parts = []
            frames_in_chunk = 0

        try:
            with loopback.recorder(
                samplerate=self.samplerate,
                channels=2,
            ) as loop_recorder:
                mic_context = (
                    microphone.recorder(samplerate=self.samplerate, channels=1)
                    if microphone is not None
                    else None
                )
                if mic_context is None:
                    if on_started is not None:
                        on_started()
                    while not stop_event.is_set():
                        data = loop_recorder.record(numframes=block_frames)
                        if data is None or len(data) == 0:
                            continue
                        mixed = np.asarray(data, dtype=np.float32).mean(axis=1)
                        chunk_parts.append(mixed)
                        frames_in_chunk += len(mixed)
                        if frames_in_chunk >= chunk_frames:
                            flush()
                    flush()
                else:
                    with mic_context as mic_recorder:
                        if on_started is not None:
                            on_started()
                        while not stop_event.is_set():
                            loop_data = loop_recorder.record(numframes=block_frames)
                            mic_data = mic_recorder.record(numframes=block_frames)
                            if loop_data is None or len(loop_data) == 0:
                                continue
                            loop_mono = np.asarray(loop_data, dtype=np.float32).mean(
                                axis=1
                            )
                            if mic_data is not None and len(mic_data) > 0:
                                mic_mono = np.asarray(
                                    mic_data, dtype=np.float32
                                ).mean(axis=1)
                                length = min(len(loop_mono), len(mic_mono))
                                mixed = (
                                    loop_mono[:length]
                                    + mic_mono[:length] * self.mic_gain
                                )
                            else:
                                mixed = loop_mono
                            chunk_parts.append(mixed)
                            frames_in_chunk += len(mixed)
                            if frames_in_chunk >= chunk_frames:
                                flush()
                        flush()
        except RuntimeError:
            raise
        except Exception as exc:
            raise RuntimeError(f"Gagal merekam audio rapat: {exc}") from exc
