import {
  BACKEND_URL,
  CHUNK_INTERVAL_MS,
  errorMessage,
  isLanguage,
  isRecord,
  type ActionResponse,
  type Language,
  type OffscreenChunkErrorMessage,
  type OffscreenStateMessage,
  type OffscreenStatus,
  type OffscreenTranscriptMessage,
} from './protocol';

const UPLOAD_TIMEOUT_MS = 180_000;
const DEFAULT_CHUNK_INTERVAL_MS = CHUNK_INTERVAL_MS;

interface RecorderFormat {
  mimeType: string;
  extension: string;
}

const CANDIDATE_FORMATS: RecorderFormat[] = [
  { mimeType: 'audio/webm;codecs=opus', extension: 'webm' },
  { mimeType: 'audio/webm', extension: 'webm' },
  { mimeType: 'audio/ogg;codecs=opus', extension: 'ogg' },
  { mimeType: 'audio/mp4', extension: 'm4a' },
];

function pickRecorderFormat(): RecorderFormat {
  for (const format of CANDIDATE_FORMATS) {
    if (MediaRecorder.isTypeSupported(format.mimeType)) {
      return format;
    }
  }
  return { mimeType: '', extension: 'webm' };
}

let recorderFormat: RecorderFormat = pickRecorderFormat();

let currentStream: MediaStream | null = null;
let audioContext: AudioContext | null = null;
let audioSource: MediaStreamAudioSourceNode | null = null;
let activeRecorder: MediaRecorder | null = null;
let activeRecorderDone: Promise<void> | null = null;
let resolveActiveRecorderDone: (() => void) | null = null;
let chunkTimer: number | null = null;

let recordingActive = false;
let stoppingPromise: Promise<void> | null = null;
let chunkIntervalMs = DEFAULT_CHUNK_INTERVAL_MS;
let language: Language = 'id';
let chunkIndex = 0;
let sessionStartedAt: number | null = null;
let uploadChain: Promise<void> = Promise.resolve();

function safeRuntimeSend(message: object): void {
  chrome.runtime.sendMessage(message).catch(() => {
    // Service worker sedang tidak aktif atau belum siap.
  });
}

function notifyState(status: OffscreenStatus, error: string | null = null): void {
  const message: OffscreenStateMessage = {
    type: 'OFFSCREEN_STATE',
    status,
    startedAt:
      status === 'idle' || status === 'error' ? null : sessionStartedAt,
    error,
  };
  safeRuntimeSend(message);
}

function notifyChunkError(index: number, message: string): void {
  const payload: OffscreenChunkErrorMessage = {
    type: 'CHUNK_ERROR',
    chunkIndex: index,
    message,
  };
  safeRuntimeSend(payload);
}

function extensionForBlob(blob: Blob): string {
  const type = (blob.type || recorderFormat.mimeType).toLowerCase();
  if (type.includes('ogg')) {
    return 'ogg';
  }
  if (type.includes('mp4') || type.includes('m4a')) {
    return 'm4a';
  }
  if (type.includes('mpeg') || type.includes('mp3')) {
    return 'mp3';
  }
  if (type.includes('wav')) {
    return 'wav';
  }
  return recorderFormat.extension || 'webm';
}

function formatDetail(payload: unknown): string {
  if (!isRecord(payload)) {
    return '';
  }
  const detail = payload.detail;
  if (typeof detail === 'string') {
    return detail;
  }
  if (Array.isArray(detail)) {
    const parts = detail
      .map((item) => {
        if (typeof item === 'string') {
          return item;
        }
        if (isRecord(item) && typeof item.msg === 'string') {
          return item.msg;
        }
        return '';
      })
      .filter((part) => part.length > 0);
    return parts.join('; ');
  }
  return '';
}

async function uploadChunk(
  blob: Blob,
  index: number,
  startedAt: number,
  durationMs: number,
): Promise<void> {
  const form = new FormData();
  const extension = extensionForBlob(blob);
  form.append('file', blob, `chunk-${String(index).padStart(4, '0')}.${extension}`);
  form.append('language', language);

  const controller = new AbortController();
  const timeoutId = window.setTimeout(
    () => controller.abort(),
    UPLOAD_TIMEOUT_MS,
  );

  try {
    const response = await fetch(`${BACKEND_URL}/transcribe`, {
      method: 'POST',
      body: form,
      signal: controller.signal,
    });

    const responseText = await response.text();
    let payload: unknown = null;
    if (responseText) {
      try {
        payload = JSON.parse(responseText);
      } catch {
        payload = null;
      }
    }

    if (!response.ok) {
      const detail =
        formatDetail(payload) ||
        responseText.trim() ||
        `HTTP ${response.status}`;
      throw new Error(
        `Backend menolak chunk ${index} (${response.status}): ${detail}`,
      );
    }

    if (!isRecord(payload)) {
      throw new Error(
        `Respons backend untuk chunk ${index} bukan JSON yang valid.`,
      );
    }

    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    const transcriptMessage: OffscreenTranscriptMessage = {
      type: 'TRANSCRIPT_CHUNK',
      chunkIndex: index,
      text,
      startedAt,
      durationMs,
    };
    safeRuntimeSend(transcriptMessage);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error(
        `Transkripsi chunk ${index} melebihi batas waktu ${UPLOAD_TIMEOUT_MS / 1000} detik.`,
      );
    }
    if (error instanceof TypeError) {
      throw new Error(
        `Tidak dapat terhubung ke backend di ${BACKEND_URL}: ${error.message}`,
      );
    }
    throw error;
  } finally {
    window.clearTimeout(timeoutId);
  }
}

function enqueueUpload(
  blob: Blob,
  index: number,
  startedAt: number,
  durationMs: number,
): void {
  uploadChain = uploadChain
    .then(() => uploadChunk(blob, index, startedAt, durationMs))
    .catch((error: unknown) => {
      const detail = errorMessage(error);
      console.error(`Upload chunk ${index} gagal:`, error);
      notifyChunkError(index, detail);
    });
}

async function releaseMedia(): Promise<void> {
  if (chunkTimer !== null) {
    window.clearTimeout(chunkTimer);
    chunkTimer = null;
  }

  if (audioSource) {
    try {
      audioSource.disconnect();
    } catch {
      // Sudah terputus.
    }
    audioSource = null;
  }

  if (audioContext) {
    try {
      await audioContext.close();
    } catch {
      // Sudah tertutup.
    }
    audioContext = null;
  }

  if (currentStream) {
    for (const track of currentStream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Track sudah berhenti.
      }
    }
    currentStream = null;
  }
}

async function waitForRecorderDone(done: Promise<void> | null): Promise<void> {
  if (!done) {
    return;
  }
  let timeoutId: number | null = null;
  try {
    await Promise.race([
      done,
      new Promise<void>((resolve) => {
        timeoutId = window.setTimeout(resolve, 3000);
      }),
    ]);
  } finally {
    if (timeoutId !== null) {
      window.clearTimeout(timeoutId);
    }
  }
}

async function failRecording(message: string): Promise<void> {
  if (!recordingActive && !activeRecorder && !currentStream) {
    return;
  }

  recordingActive = false;

  if (chunkTimer !== null) {
    window.clearTimeout(chunkTimer);
    chunkTimer = null;
  }

  const recorder = activeRecorder;
  if (recorder) {
    const done = activeRecorderDone;
    if (recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        resolveActiveRecorderDone?.();
      }
    }
    await waitForRecorderDone(done);
  }

  try {
    await uploadChain;
  } catch {
    // uploadChain sudah menangani error per chunk.
  }

  await releaseMedia();
  activeRecorder = null;
  activeRecorderDone = null;
  resolveActiveRecorderDone = null;
  notifyState('error', message);
}

function startNextChunk(): void {
  if (!recordingActive || !currentStream) {
    return;
  }

  const stream = currentStream;
  const index = ++chunkIndex;
  const startedAt = Date.now();
  const chunks: Blob[] = [];

  let recorder: MediaRecorder;
  try {
    const options: MediaRecorderOptions = recorderFormat.mimeType
      ? { mimeType: recorderFormat.mimeType }
      : {};
    recorder = new MediaRecorder(stream, options);
  } catch (error) {
    throw new Error(
      `MediaRecorder tidak dapat dibuat: ${errorMessage(error)}`,
    );
  }

  let resolveDone: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  activeRecorder = recorder;
  activeRecorderDone = done;
  resolveActiveRecorderDone = resolveDone;

  recorder.ondataavailable = (event: BlobEvent) => {
    if (event.data && event.data.size > 0) {
      chunks.push(event.data);
    }
  };

  recorder.onerror = (event: Event) => {
    const errorEvent = event as Event & { error?: DOMException | null };
    const detail =
      errorEvent.error?.message || 'Terjadi kesalahan pada MediaRecorder.';
    if (recordingActive) {
      void failRecording(detail);
    }
  };

  recorder.onstop = () => {
    if (chunkTimer !== null) {
      window.clearTimeout(chunkTimer);
      chunkTimer = null;
    }

    const mimeType =
      recorder.mimeType || recorderFormat.mimeType || 'audio/webm';
    const blob = new Blob(chunks, { type: mimeType });
    if (blob.size > 0) {
      enqueueUpload(blob, index, startedAt, Date.now() - startedAt);
    }

    if (activeRecorder === recorder) {
      activeRecorder = null;
      activeRecorderDone = null;
      const resolve = resolveActiveRecorderDone;
      resolveActiveRecorderDone = null;
      resolve?.();
    }

    if (recordingActive) {
      try {
        startNextChunk();
      } catch (error) {
        void failRecording(errorMessage(error));
      }
    }
  };

  try {
    recorder.start();
  } catch (error) {
    if (activeRecorder === recorder) {
      activeRecorder = null;
      activeRecorderDone = null;
      resolveActiveRecorderDone = null;
    }
    resolveDone();
    throw new Error(`MediaRecorder gagal dimulai: ${errorMessage(error)}`);
  }

  chunkTimer = window.setTimeout(() => {
    chunkTimer = null;
    if (activeRecorder === recorder && recorder.state === 'recording') {
      try {
        recorder.stop();
      } catch (error) {
        void failRecording(
          `Gagal menghentikan chunk ${index}: ${errorMessage(error)}`,
        );
      }
    }
  }, chunkIntervalMs);
}

async function startRecording(
  streamId: string,
  selectedLanguage: Language,
  intervalMs: number,
): Promise<void> {
  if (recordingActive || currentStream) {
    throw new Error('Perekaman sudah berjalan di offscreen document.');
  }
  if (!streamId) {
    throw new Error('Stream ID tab tidak tersedia.');
  }

  let stream: MediaStream | null = null;

  try {
    const constraints = {
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    } as unknown as MediaStreamConstraints;

    stream = await navigator.mediaDevices.getUserMedia(constraints);
    currentStream = stream;

    try {
      const context = new AudioContext();
      audioContext = context;
      const source = context.createMediaStreamSource(stream);
      audioSource = source;
      source.connect(context.destination);
      await context.resume();
    } catch (error) {
      console.warn('Gagal memutar audio tab kembali ke pengguna:', error);
    }

    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => {
        if (recordingActive) {
          void failRecording(
            'Sumber audio tab berhenti (tab ditutup, navigasi, atau capture dihentikan).',
          );
        }
      });
    }

    recorderFormat = pickRecorderFormat();
    language = isLanguage(selectedLanguage) ? selectedLanguage : 'id';
    chunkIntervalMs =
      typeof intervalMs === 'number' && intervalMs >= 1000
        ? intervalMs
        : DEFAULT_CHUNK_INTERVAL_MS;
    chunkIndex = 0;
    uploadChain = Promise.resolve();
    sessionStartedAt = Date.now();
    recordingActive = true;

    startNextChunk();
    notifyState('recording');
  } catch (error) {
    recordingActive = false;
    await releaseMedia();
    throw error;
  }
}

async function stopRecording(): Promise<void> {
  if (stoppingPromise) {
    return stoppingPromise;
  }

  if (!recordingActive && !activeRecorder && !currentStream) {
    return;
  }

  stoppingPromise = (async () => {
    recordingActive = false;
    notifyState('stopping');

    if (chunkTimer !== null) {
      window.clearTimeout(chunkTimer);
      chunkTimer = null;
    }

    const recorder = activeRecorder;
    if (recorder) {
      const done = activeRecorderDone;
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          resolveActiveRecorderDone?.();
        }
      }
      await waitForRecorderDone(done);
    }

    try {
      await uploadChain;
    } catch {
      // uploadChain sudah menangani error per chunk.
    }

    await releaseMedia();
    activeRecorder = null;
    activeRecorderDone = null;
    resolveActiveRecorderDone = null;
  })();

  try {
    await stoppingPromise;
  } finally {
    stoppingPromise = null;
  }
}

chrome.runtime.onMessage.addListener(
  (message: unknown, _sender, sendResponse: (response: ActionResponse) => void) => {
    if (!isRecord(message) || typeof message.type !== 'string') {
      return undefined;
    }

    if (message.type === 'OFFSCREEN_START') {
      const streamId = typeof message.streamId === 'string' ? message.streamId : '';
      const selectedLanguage: Language = isLanguage(message.language)
        ? message.language
        : 'id';
      const intervalMs =
        typeof message.chunkIntervalMs === 'number'
          ? message.chunkIntervalMs
          : DEFAULT_CHUNK_INTERVAL_MS;

      void startRecording(streamId, selectedLanguage, intervalMs)
        .then(() => {
          sendResponse({ ok: true });
        })
        .catch((error: unknown) => {
          const detail = errorMessage(error);
          console.error('Gagal memulai perekaman offscreen:', error);
          sendResponse({ ok: false, error: detail });
        });
      return true;
    }

    if (message.type === 'OFFSCREEN_STOP') {
      void stopRecording()
        .then(() => {
          sendResponse({ ok: true });
          notifyState('idle');
        })
        .catch((error: unknown) => {
          const detail = errorMessage(error);
          console.error('Gagal menghentikan perekaman offscreen:', error);
          sendResponse({ ok: false, error: detail });
        });
      return true;
    }

    return undefined;
  },
);
