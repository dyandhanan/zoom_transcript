from __future__ import annotations

import os
import queue
import threading
from pathlib import Path
from typing import Any

import requests
import tkinter as tk
from tkinter import filedialog, messagebox, scrolledtext, ttk

from recorder import (
    LoopbackDevice,
    MeetingRecorder,
    list_input_devices,
    list_loopback_devices,
)

DEFAULT_BACKEND_URL = "http://127.0.0.1:8000"
DEFAULT_CHUNK_SECONDS = 25.0
LANGUAGE_CHOICES = {
    "Bahasa Indonesia (id)": "id",
    "English (en)": "en",
}
NO_MIC_LABEL = "Tidak digabung"


def _response_detail(response: requests.Response) -> str:
    try:
        payload = response.json()
    except ValueError:
        text = (response.text or "").strip()
        return text[:400] if text else f"HTTP {response.status_code}"
    if isinstance(payload, dict):
        detail = payload.get("detail") or payload.get("message")
        if detail:
            return str(detail)
    return f"HTTP {response.status_code}"


class NotulensiApp:
    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        self.root.title("Zoom Notulensi Desktop")
        self.root.geometry("960x740")
        self.root.minsize(820, 620)

        self.backend_var = tk.StringVar(
            value=os.getenv("BACKEND_URL", DEFAULT_BACKEND_URL).rstrip("/")
        )
        self.device_var = tk.StringVar()
        self.mic_var = tk.StringVar(value=NO_MIC_LABEL)
        self.language_var = tk.StringVar(value=next(iter(LANGUAGE_CHOICES)))
        self.chunk_seconds_var = tk.StringVar(value=str(DEFAULT_CHUNK_SECONDS))
        self.health_var = tk.StringVar(value="Memeriksa backend...")
        self.status_var = tk.StringVar(value="Siap.")
        self.chunk_info_var = tk.StringVar(value="Chunk: 0 selesai")

        self.loopback_devices: list[LoopbackDevice] = []
        self.input_devices: list[LoopbackDevice] = []
        self.loopback_labels: dict[str, str] = {}
        self.input_labels: dict[str, str] = {}

        self.ui_queue: queue.Queue[tuple[str, Any]] = queue.Queue()
        self.chunk_queue: queue.Queue[tuple[int, bytes] | None] = queue.Queue()
        self.stop_event = threading.Event()
        self.capture_thread: threading.Thread | None = None
        self.worker_thread: threading.Thread | None = None

        self.backend_online = False
        self.opencode_available = False
        self.recording = False
        self.stopping = False
        self.summarizing = False
        self.run_id = 0
        self.record_error_occurred = False
        self.transcript_parts: list[str] = []
        self.markdown = ""
        self.chunks_done = 0
        self.closing = False

        self._build_ui()
        self._refresh_buttons()
        self.root.protocol("WM_DELETE_WINDOW", self._on_close)
        self.root.after(100, self._process_ui_queue)

        self._check_health()
        self._refresh_devices()

    # ---------- UI ----------
    def _build_ui(self) -> None:
        style = ttk.Style()
        try:
            style.theme_use("clam")
        except tk.TclError:
            pass

        main = ttk.Frame(self.root, padding=12)
        main.pack(fill="both", expand=True)

        header = ttk.Frame(main)
        header.pack(fill="x")
        ttk.Label(
            header,
            text="Zoom Notulensi Desktop",
            font=("Segoe UI", 16, "bold"),
        ).pack(side="left")
        self.health_label = ttk.Label(header, textvariable=self.health_var)
        self.health_label.pack(side="right")

        settings = ttk.LabelFrame(main, text="Sumber Audio & Backend", padding=10)
        settings.pack(fill="x", pady=(10, 8))
        settings.columnconfigure(1, weight=1)
        settings.columnconfigure(3, weight=1)

        ttk.Label(settings, text="Backend URL").grid(
            row=0, column=0, sticky="w", padx=(0, 6), pady=3
        )
        ttk.Entry(settings, textvariable=self.backend_var).grid(
            row=0, column=1, sticky="ew", padx=(0, 12), pady=3
        )
        ttk.Label(settings, text="Bahasa transkripsi").grid(
            row=0, column=2, sticky="w", padx=(0, 6), pady=3
        )
        self.language_combo = ttk.Combobox(
            settings,
            textvariable=self.language_var,
            values=list(LANGUAGE_CHOICES),
            state="readonly",
            width=22,
        )
        self.language_combo.grid(row=0, column=3, sticky="ew", pady=3)

        ttk.Label(settings, text="Audio Zoom Desktop").grid(
            row=1, column=0, sticky="w", padx=(0, 6), pady=3
        )
        self.device_combo = ttk.Combobox(
            settings,
            textvariable=self.device_var,
            state="readonly",
        )
        self.device_combo.grid(
            row=1, column=1, sticky="ew", padx=(0, 12), pady=3
        )
        self.refresh_button = ttk.Button(
            settings, text="Muat Ulang Perangkat", command=self._refresh_devices
        )
        self.refresh_button.grid(row=1, column=2, columnspan=2, sticky="ew", pady=3)

        ttk.Label(settings, text="Mikrofon (opsional)").grid(
            row=2, column=0, sticky="w", padx=(0, 6), pady=3
        )
        self.mic_combo = ttk.Combobox(
            settings,
            textvariable=self.mic_var,
            state="readonly",
        )
        self.mic_combo.grid(row=2, column=1, sticky="ew", padx=(0, 12), pady=3)
        ttk.Label(settings, text="Gabungkan suara Anda dengan audio rapat.").grid(
            row=2, column=2, columnspan=2, sticky="w", pady=3
        )

        ttk.Label(settings, text="Panjang chunk (detik)").grid(
            row=3, column=0, sticky="w", padx=(0, 6), pady=3
        )
        self.chunk_spin = ttk.Spinbox(
            settings,
            from_=5,
            to=60,
            increment=1,
            textvariable=self.chunk_seconds_var,
            width=8,
        )
        self.chunk_spin.grid(row=3, column=1, sticky="w", pady=3)
        self.check_button = ttk.Button(
            settings, text="Cek Backend", command=self._check_health
        )
        self.check_button.grid(row=3, column=2, columnspan=2, sticky="ew", pady=3)

        controls = ttk.Frame(main)
        controls.pack(fill="x", pady=(2, 8))
        self.start_button = ttk.Button(
            controls, text="● Mulai Rekam", command=self._start_recording
        )
        self.start_button.pack(side="left")
        self.stop_button = ttk.Button(
            controls, text="■ Stop", command=self._stop_recording
        )
        self.stop_button.pack(side="left", padx=(6, 0))
        self.summarize_button = ttk.Button(
            controls, text="Generate Notulensi", command=self._summarize
        )
        self.summarize_button.pack(side="left", padx=(18, 0))
        self.save_button = ttk.Button(
            controls, text="Download .md", command=self._save_markdown
        )
        self.save_button.pack(side="left", padx=(6, 0))
        self.clear_button = ttk.Button(
            controls, text="Clear", command=self._clear_all
        )
        self.clear_button.pack(side="right")

        status_frame = ttk.Frame(main)
        status_frame.pack(fill="x", pady=(0, 6))
        ttk.Label(status_frame, textvariable=self.status_var).pack(side="left")
        ttk.Label(status_frame, textvariable=self.chunk_info_var).pack(side="right")

        notebook = ttk.Notebook(main)
        notebook.pack(fill="both", expand=True)

        transcript_tab = ttk.Frame(notebook, padding=4)
        notebook.add(transcript_tab, text="Transkrip")
        self.transcript_text = scrolledtext.ScrolledText(
            transcript_tab,
            wrap="word",
            font=("Segoe UI", 11),
            state="disabled",
            padx=8,
            pady=8,
        )
        self.transcript_text.pack(fill="both", expand=True)

        summary_tab = ttk.Frame(notebook, padding=4)
        notebook.add(summary_tab, text="Notulensi Markdown")
        self.summary_text = scrolledtext.ScrolledText(
            summary_tab,
            wrap="word",
            font=("Segoe UI", 11),
            state="disabled",
            padx=8,
            pady=8,
        )
        self.summary_text.pack(fill="both", expand=True)

        ttk.Label(
            main,
            text=(
                "Rekam audio yang diputar Zoom Desktop lewat WASAPI loopback. "
                "Backend harus berjalan di URL di atas."
            ),
        ).pack(anchor="w", pady=(6, 0))

    def _backend_url(self) -> str:
        return (self.backend_var.get() or DEFAULT_BACKEND_URL).strip().rstrip("/")

    def _selected_loopback(self) -> LoopbackDevice | None:
        device_id = self.loopback_labels.get(self.device_var.get())
        for device in self.loopback_devices:
            if device.id == device_id:
                return device
        return None

    def _selected_microphone(self) -> LoopbackDevice | None:
        label = self.mic_var.get()
        if label == NO_MIC_LABEL:
            return None
        device_id = self.input_labels.get(label)
        for device in self.input_devices:
            if device.id == device_id:
                return device
        return None

    def _chunk_seconds(self) -> float:
        try:
            value = float(self.chunk_seconds_var.get())
        except ValueError:
            return DEFAULT_CHUNK_SECONDS
        return min(60.0, max(5.0, value))

    def _set_text(self, widget: scrolledtext.ScrolledText, content: str) -> None:
        widget.configure(state="normal")
        widget.delete("1.0", "end")
        widget.insert("1.0", content)
        widget.configure(state="disabled")
        widget.see("end")

    def _append_transcript(self, text: str) -> None:
        self.transcript_text.configure(state="normal")
        if self.transcript_text.get("1.0", "end-1c").strip():
            self.transcript_text.insert("end", "\n")
        self.transcript_text.insert("end", text)
        self.transcript_text.configure(state="disabled")
        self.transcript_text.see("end")

    def _refresh_buttons(self) -> None:
        busy = self.recording or self.stopping
        can_summarize = (
            bool(self.transcript_parts)
            and self.backend_online
            and self.opencode_available
            and not busy
            and not self.summarizing
        )
        self.start_button.configure(
            state=("disabled" if busy or not self.loopback_devices else "normal")
        )
        self.stop_button.configure(state=("normal" if self.recording else "disabled"))
        self.summarize_button.configure(
            state=("normal" if can_summarize else "disabled")
        )
        self.save_button.configure(
            state=("normal" if self.markdown and not self.summarizing else "disabled")
        )
        self.clear_button.configure(
            state=("disabled" if self.summarizing else "normal")
        )
        settings_state = "disabled" if busy or self.summarizing else "readonly"
        self.device_combo.configure(state=settings_state)
        self.mic_combo.configure(state=settings_state)
        self.language_combo.configure(state=settings_state)
        self.refresh_button.configure(
            state=("disabled" if busy or self.summarizing else "normal")
        )
        self.check_button.configure(
            state=("disabled" if busy or self.summarizing else "normal")
        )
        self.chunk_spin.configure(
            state=("disabled" if busy or self.summarizing else "normal")
        )

    def _set_health_ui(
        self,
        online: bool,
        opencode_available: bool,
        message: str,
        color: str,
    ) -> None:
        self.backend_online = online
        self.opencode_available = opencode_available
        self.health_var.set(message)
        self.health_label.configure(foreground=color)
        self._refresh_buttons()

    # ---------- Health & devices ----------
    def _check_health(self) -> None:
        url = self._backend_url()
        self.health_var.set("Memeriksa backend...")
        self.health_label.configure(foreground="#555555")
        self.backend_online = False
        self.opencode_available = False
        self._refresh_buttons()
        threading.Thread(
            target=self._health_worker, args=(url,), daemon=True
        ).start()

    def _health_worker(self, url: str) -> None:
        try:
            response = requests.get(f"{url}/health", timeout=4)
            response.raise_for_status()
            payload = response.json()
            if not isinstance(payload, dict):
                raise ValueError("Respons health tidak valid.")
            opencode = payload.get("opencode_available") is True
            whisper = payload.get("whisper_model", "-")
            if opencode:
                message = f"Backend online · Whisper {whisper} · OpenCode siap"
                color = "#15803d"
            else:
                message = (
                    f"Backend online · Whisper {whisper} · OpenCode tidak ditemukan"
                )
                color = "#b45309"
            self.ui_queue.put(("health", (True, opencode, message, color)))
        except Exception as exc:
            self.ui_queue.put(
                (
                    "health",
                    (
                        False,
                        False,
                        f"Backend offline: {exc}",
                        "#b91c1c",
                    ),
                )
            )

    def _refresh_devices(self) -> None:
        self.device_var.set("Memuat perangkat...")
        self.device_combo.configure(values=("Memuat perangkat...",))
        self._refresh_buttons()
        threading.Thread(target=self._devices_worker, daemon=True).start()

    def _devices_worker(self) -> None:
        try:
            loopbacks = list_loopback_devices()
            inputs = list_input_devices()
            self.ui_queue.put(("devices", (loopbacks, inputs, None)))
        except Exception as exc:
            self.ui_queue.put(("devices", ([], [], str(exc))))

    def _handle_devices(
        self,
        loopbacks: list[LoopbackDevice],
        inputs: list[LoopbackDevice],
        error: str | None,
    ) -> None:
        self.loopback_devices = loopbacks
        self.input_devices = inputs
        self.loopback_labels = {}
        self.input_labels = {}

        def unique_labels(devices: list[LoopbackDevice]) -> list[str]:
            counts: dict[str, int] = {}
            labels: list[str] = []
            for device in devices:
                base = device.name + (" (default)" if device.is_default else "")
                counts[base] = counts.get(base, 0) + 1
                label = (
                    base
                    if counts[base] == 1
                    else f"{base} #{counts[base]}"
                )
                labels.append(label)
            return labels

        loopback_names = unique_labels(loopbacks)
        for label, device in zip(loopback_names, loopbacks):
            self.loopback_labels[label] = device.id
        self.device_combo.configure(values=loopback_names)
        if loopback_names:
            default_label = next(
                (
                    label
                    for label, device in zip(loopback_names, loopbacks)
                    if device.is_default
                ),
                loopback_names[0],
            )
            self.device_var.set(default_label)
        else:
            self.device_var.set("")

        input_names = unique_labels(inputs)
        for label, device in zip(input_names, inputs):
            self.input_labels[label] = device.id
        mic_values = [NO_MIC_LABEL, *input_names]
        self.mic_combo.configure(values=mic_values)
        default_mic_label = next(
            (
                label
                for label, device in zip(input_names, inputs)
                if device.is_default
            ),
            NO_MIC_LABEL,
        )
        self.mic_var.set(default_mic_label)

        if error:
            self.status_var.set(f"Gagal memuat perangkat: {error}")
            if not self.closing:
                messagebox.showwarning(
                    "Perangkat audio",
                    "Perangkat audio tidak dapat dimuat.\n\n"
                    f"{error}\n\n"
                    "Pastikan paket 'soundcard' dan 'numpy' terpasang.",
                )
        elif not loopbacks:
            self.status_var.set("Tidak ada perangkat output loopback yang ditemukan.")
        else:
            self.status_var.set(
                f"Ditemukan {len(loopbacks)} audio output dan {len(inputs)} mikrofon."
            )
        self._refresh_buttons()

    # ---------- Recording ----------
    def _start_recording(self) -> None:
        if self.recording or self.stopping:
            return
        if not self.opencode_available or not self.backend_online:
            self._check_health()
        device = self._selected_loopback()
        if device is None:
            messagebox.showwarning(
                "Audio Zoom Desktop",
                "Pilih perangkat audio output terlebih dahulu. "
                "Jika daftar kosong, klik 'Muat Ulang Perangkat'.",
            )
            return
        if self.transcript_parts:
            replace = messagebox.askyesno(
                "Mulai rekaman baru",
                "Transkrip dan notulensi sebelumnya akan dihapus. Lanjutkan?",
            )
            if not replace:
                return

        self._clear_transcript_only()
        self.transcript_parts = []
        self.markdown = ""
        self.chunks_done = 0
        self.chunk_info_var.set("Chunk: 0 selesai")
        self._set_text(self.summary_text, "")

        language = LANGUAGE_CHOICES.get(self.language_var.get(), "id")
        microphone = self._selected_microphone()
        recorder = MeetingRecorder(
            loopback_id=device.id,
            microphone_id=microphone.id if microphone else None,
            chunk_seconds=self._chunk_seconds(),
        )

        self.run_id += 1
        run_id = self.run_id
        stop_event = threading.Event()
        chunk_queue: queue.Queue[tuple[int, bytes] | None] = queue.Queue()
        self.stop_event = stop_event
        self.chunk_queue = chunk_queue
        self.recording = True
        self.stopping = False
        self.record_error_occurred = False
        backend_url = self._backend_url()
        self.status_var.set("Menyiapkan perekaman audio...")
        self._refresh_buttons()

        self.worker_thread = threading.Thread(
            target=self._transcribe_worker,
            args=(run_id, chunk_queue, stop_event, language, backend_url),
            daemon=True,
        )
        self.worker_thread.start()
        self.capture_thread = threading.Thread(
            target=self._capture_worker,
            args=(run_id, recorder, stop_event, chunk_queue),
            daemon=True,
        )
        self.capture_thread.start()

    def _capture_worker(
        self,
        run_id: int,
        recorder: MeetingRecorder,
        stop_event: threading.Event,
        chunk_queue: queue.Queue[tuple[int, bytes] | None],
    ) -> None:
        def on_chunk(wav_bytes: bytes, index: int) -> None:
            # Chunk terakhir saat Stop tetap dikirim agar tidak ada audio terbuang.
            chunk_queue.put((index, wav_bytes))

        try:
            recorder.capture(
                stop_event,
                on_chunk=on_chunk,
                on_started=lambda: self.ui_queue.put(
                    ("recording_started", run_id)
                ),
            )
        except Exception as exc:
            self.ui_queue.put(("record_error", (run_id, str(exc))))
        finally:
            stop_event.set()
            chunk_queue.put(None)

    def _transcribe_worker(
        self,
        run_id: int,
        chunk_queue: queue.Queue[tuple[int, bytes] | None],
        stop_event: threading.Event,
        language: str,
        backend_url: str,
    ) -> None:
        completed = 0
        try:
            while True:
                if run_id != self.run_id:
                    break
                try:
                    item = chunk_queue.get(timeout=0.5)
                except queue.Empty:
                    continue
                if item is None or run_id != self.run_id:
                    break
                index, wav_bytes = item
                self.ui_queue.put(
                    ("status", (run_id, f"Mentranskripsi chunk #{index}..."))
                )
                try:
                    text = self._post_transcribe(
                        backend_url, language, wav_bytes, index
                    )
                except Exception as exc:
                    if run_id == self.run_id:
                        self.ui_queue.put(
                            ("chunk_error", (run_id, f"Chunk #{index} gagal: {exc}"))
                        )
                    continue
                if run_id != self.run_id:
                    break
                completed += 1
                self.ui_queue.put(("chunk_done", (run_id, completed)))
                if text:
                    self.ui_queue.put(("transcript", (run_id, text)))
        finally:
            if run_id == self.run_id:
                self.ui_queue.put(("worker_finished", run_id))

    def _post_transcribe(
        self,
        backend_url: str,
        language: str,
        wav_bytes: bytes,
        index: int,
    ) -> str:
        response = requests.post(
            f"{backend_url}/transcribe",
            files={"file": (f"chunk-{index:04d}.wav", wav_bytes, "audio/wav")},
            data={"language": language},
            timeout=(5, 600),
        )
        if response.status_code >= 400:
            raise RuntimeError(_response_detail(response))
        payload = response.json()
        text = payload.get("text", "") if isinstance(payload, dict) else ""
        return str(text).strip()

    def _stop_recording(self) -> None:
        if not self.recording and not self.stopping:
            return
        # UI langsung berhenti merekam. Chunk terakhir tetap diproses di latar
        # belakang tanpa memblokir tombol Start/Generate.
        self.stop_event.set()
        self.recording = False
        self.stopping = False
        if self.transcript_parts:
            self.status_var.set(
                "Rekaman dihentikan. Sisa chunk masih diproses di latar belakang..."
            )
        else:
            self.status_var.set(
                "Rekaman dihentikan. Memproses audio terakhir di latar belakang..."
            )
        self._refresh_buttons()

    # ---------- Summarize / save / clear ----------
    def _summarize(self) -> None:
        transcript = "\n".join(self.transcript_parts).strip()
        if not transcript:
            messagebox.showinfo(
                "Notulensi",
                "Transkrip masih kosong. Rekam rapat terlebih dahulu.",
            )
            return
        self.summarizing = True
        self.status_var.set("Menyusun notulensi via OpenCode CLI...")
        self._refresh_buttons()
        threading.Thread(
            target=self._summarize_worker,
            args=(transcript, self._backend_url()),
            daemon=True,
        ).start()

    def _summarize_worker(self, transcript: str, url: str) -> None:
        try:
            response = requests.post(
                f"{url}/summarize",
                json={"transcript": transcript},
                timeout=(5, 660),
            )
            if response.status_code >= 400:
                raise RuntimeError(_response_detail(response))
            payload = response.json()
            markdown = payload.get("markdown", "") if isinstance(payload, dict) else ""
            if not str(markdown).strip():
                raise RuntimeError("Backend mengembalikan notulensi kosong.")
            self.ui_queue.put(("summary", str(markdown)))
        except Exception as exc:
            self.ui_queue.put(("summary_error", str(exc)))

    def _save_markdown(self) -> None:
        if not self.markdown:
            return
        initial_dir = Path.home() / "Documents"
        path = filedialog.asksaveasfilename(
            title="Simpan notulensi",
            initialdir=str(initial_dir) if initial_dir.exists() else str(Path.home()),
            initialfile="notulensi-rapat.md",
            defaultextension=".md",
            filetypes=[("Markdown", "*.md"), ("Semua file", "*.*")],
        )
        if not path:
            return
        try:
            Path(path).write_text(self.markdown, encoding="utf-8")
        except OSError as exc:
            messagebox.showerror("Simpan gagal", f"Gagal menyimpan file:\n{exc}")
            return
        self.status_var.set(f"Notulensi disimpan: {path}")

    def _clear_transcript_only(self) -> None:
        self._set_text(self.transcript_text, "")

    def _clear_all(self) -> None:
        if self.recording or self.stopping or self.summarizing:
            return
        if self.transcript_parts or self.markdown:
            confirm = messagebox.askyesno(
                "Clear",
                "Hapus transkrip dan notulensi?",
            )
            if not confirm:
                return
        self.transcript_parts = []
        self.markdown = ""
        self.chunks_done = 0
        self.chunk_info_var.set("Chunk: 0 selesai")
        self._clear_transcript_only()
        self._set_text(self.summary_text, "")
        self.status_var.set("Transkrip dan notulensi dihapus.")
        self._refresh_buttons()

    # ---------- Event loop ----------
    def _process_ui_queue(self) -> None:
        if self.closing:
            return
        try:
            while True:
                event, payload = self.ui_queue.get_nowait()
                self._handle_event(event, payload)
        except queue.Empty:
            pass
        self.root.after(100, self._process_ui_queue)

    def _handle_event(self, event: str, payload: Any) -> None:
        if event == "health":
            online, opencode, message, color = payload
            self._set_health_ui(online, opencode, message, color)
        elif event == "devices":
            self._handle_devices(*payload)
        elif event == "recording_started":
            run_id = payload
            if run_id != self.run_id:
                return
            self.recording = True
            self.stopping = False
            self.status_var.set("Merekam audio Zoom Desktop... klik Stop untuk selesai.")
            self._refresh_buttons()
        elif event == "status":
            run_id, text = payload
            if run_id == self.run_id:
                self.status_var.set(str(text))
        elif event == "chunk_done":
            run_id, count = payload
            if run_id != self.run_id:
                return
            self.chunks_done = int(count)
            self.chunk_info_var.set(f"Chunk: {self.chunks_done} selesai")
            self._refresh_buttons()
        elif event == "transcript":
            run_id, text = payload
            if run_id != self.run_id:
                return
            self.transcript_parts.append(str(text))
            self._append_transcript(str(text))
            self._refresh_buttons()
        elif event == "chunk_error":
            run_id, text = payload
            if run_id == self.run_id:
                self.status_var.set(str(text))
        elif event == "record_error":
            run_id, error_text = payload
            if run_id != self.run_id:
                return
            self.record_error_occurred = True
            self.recording = False
            self.stopping = False
            self.status_var.set(f"Gagal merekam: {error_text}")
            self._refresh_buttons()
            messagebox.showerror(
                "Perekaman gagal",
                "Perekaman audio Zoom Desktop gagal.\n\n"
                f"{error_text}\n\n"
                "Pastikan perangkat output tersedia dan tidak dipakai eksklusif.",
            )
        elif event == "worker_finished":
            if payload != self.run_id:
                return
            self.recording = False
            self.stopping = False
            if self.record_error_occurred:
                self._refresh_buttons()
                return
            if self.transcript_parts:
                self.status_var.set(
                    "Semua chunk selesai diproses. Transkrip siap dibuat notulensi."
                )
            else:
                self.status_var.set(
                    "Rekaman selesai, tetapi tidak ada suara yang terdeteksi."
                )
            self._refresh_buttons()
        elif event == "summary":
            self.summarizing = False
            self.markdown = str(payload)
            self._set_text(self.summary_text, self.markdown)
            self.status_var.set("Notulensi selesai dibuat. Klik 'Download .md' untuk menyimpan.")
            self._refresh_buttons()
        elif event == "summary_error":
            self.summarizing = False
            self.status_var.set("Gagal membuat notulensi.")
            self._refresh_buttons()
            messagebox.showerror(
                "Generate Notulensi gagal",
                "Backend gagal menyusun notulensi.\n\n"
                f"{payload}\n\n"
                "Pastikan backend berjalan dan OpenCode CLI terkonfigurasi.",
            )

    def _on_close(self) -> None:
        if self.recording or self.stopping:
            confirm = messagebox.askyesno(
                "Keluar",
                "Rekaman masih berjalan. Hentikan dan keluar?",
            )
            if not confirm:
                return
        self.closing = True
        self.stop_event.set()
        self.root.destroy()


def main() -> None:
    root = tk.Tk()
    NotulensiApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
