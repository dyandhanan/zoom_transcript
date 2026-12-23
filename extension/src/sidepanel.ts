import {
  BACKEND_URL,
  DEFAULT_STATE,
  errorMessage,
  isRecord,
  type ActionResponse,
  type GetStateResponse,
  type Language,
  type RecordingState,
  type RecordingStatus,
  type TranscriptEntry,
} from './protocol';

const SUMMARY_TIMEOUT_MS = 300_000;
const HEALTH_POLL_INTERVAL_MS = 5_000;
const PREFERRED_LANGUAGE_KEY = 'preferredLanguage';

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Elemen #${id} tidak ditemukan di side panel.`);
  }
  return element as T;
}

const backendBadge = byId<HTMLSpanElement>('backend-badge');
const backendText = byId<HTMLSpanElement>('backend-text');
const languageSelect = byId<HTMLSelectElement>('language');
const startButton = byId<HTMLButtonElement>('start-button');
const stopButton = byId<HTMLButtonElement>('stop-button');
const statusDot = byId<HTMLSpanElement>('status-dot');
const statusText = byId<HTMLSpanElement>('status-text');
const timerElement = byId<HTMLSpanElement>('timer');
const errorBanner = byId<HTMLParagraphElement>('error-banner');
const chunkWarning = byId<HTMLParagraphElement>('chunk-warning');
const chunkCount = byId<HTMLSpanElement>('chunk-count');
const transcriptElement = byId<HTMLDivElement>('transcript');
const summarizeButton = byId<HTMLButtonElement>('summarize-button');
const downloadButton = byId<HTMLButtonElement>('download-button');
const summarizeError = byId<HTMLParagraphElement>('summarize-error');
const summaryEmpty = byId<HTMLParagraphElement>('summary-empty');
const summaryElement = byId<HTMLElement>('summary');

let currentState: RecordingState = { ...DEFAULT_STATE };
let entries: TranscriptEntry[] = [];
let summaryMarkdown = '';
let isGeneratingSummary = false;
let actionPending = false;
let backendOnline = false;
let opencodeAvailable = false;
let healthCheckInFlight = false;
let uiError: string | null = null;
let summarizeErrorText: string | null = null;
let lastTranscriptSignature = '';

const STATUS_LABELS: Record<RecordingStatus, string> = {
  idle: 'Siap merekam',
  starting: 'Menyiapkan perekaman...',
  recording: 'Merekam rapat',
  stopping: 'Menyelesaikan transkripsi terakhir...',
  error: 'Perekaman gagal',
};

function isActiveStatus(status: RecordingStatus): boolean {
  return status === 'starting' || status === 'recording' || status === 'stopping';
}

function normalizeState(value: unknown): RecordingState | null {
  if (!isRecord(value)) {
    return null;
  }
  const status = value.status;
  if (
    status !== 'idle' &&
    status !== 'starting' &&
    status !== 'recording' &&
    status !== 'stopping' &&
    status !== 'error'
  ) {
    return null;
  }

  return {
    status,
    language: value.language === 'en' ? 'en' : 'id',
    tabId: typeof value.tabId === 'number' ? value.tabId : null,
    tabTitle: typeof value.tabTitle === 'string' ? value.tabTitle : null,
    startedAt: typeof value.startedAt === 'number' ? value.startedAt : null,
    error: typeof value.error === 'string' ? value.error : null,
    lastChunkError:
      typeof value.lastChunkError === 'string' ? value.lastChunkError : null,
    chunksReceived:
      typeof value.chunksReceived === 'number' ? value.chunksReceived : 0,
  };
}

function normalizeEntry(value: unknown): TranscriptEntry | null {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.text !== 'string' ||
    typeof value.chunkIndex !== 'number' ||
    typeof value.receivedAt !== 'number'
  ) {
    return null;
  }

  return {
    id: value.id,
    text: value.text,
    chunkIndex: value.chunkIndex,
    startedAt: typeof value.startedAt === 'number' ? value.startedAt : null,
    durationMs: typeof value.durationMs === 'number' ? value.durationMs : null,
    receivedAt: value.receivedAt,
  };
}

function sendToBackground<T>(message: unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response: T) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new Error(lastError.message ?? 'Pesan ke background gagal.'));
        return;
      }
      resolve(response);
    });
  });
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number): string => String(value).padStart(2, '0');
  if (hours > 0) {
    return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
}

function formatClock(timestamp: number | null): string {
  if (timestamp === null) {
    return '--:--:--';
  }
  const date = new Date(timestamp);
  return [date.getHours(), date.getMinutes(), date.getSeconds()]
    .map((value) => String(value).padStart(2, '0'))
    .join(':');
}

function formatChunkMeta(entry: TranscriptEntry): string {
  const duration =
    entry.durationMs !== null
      ? ` · ${Math.max(1, Math.round(entry.durationMs / 1000))} dtk`
      : '';
  return `Chunk ${entry.chunkIndex} · ${formatClock(entry.startedAt)}${duration}`;
}

function updateTimer(): void {
  const active =
    currentState.startedAt !== null &&
    (currentState.status === 'recording' || currentState.status === 'stopping');
  if (!active || currentState.startedAt === null) {
    timerElement.hidden = true;
    timerElement.textContent = '00:00';
    return;
  }
  timerElement.hidden = false;
  timerElement.textContent = formatDuration(Date.now() - currentState.startedAt);
}

function renderTranscript(scrollToBottom: boolean): void {
  const signature =
    entries.length === 0
      ? `empty|${currentState.status}`
      : entries.map((entry) => entry.id).join(',');
  if (signature === lastTranscriptSignature) {
    return;
  }
  lastTranscriptSignature = signature;

  transcriptElement.replaceChildren();
  chunkCount.textContent = `${entries.length} chunk`;

  if (entries.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent =
      currentState.status === 'starting' || currentState.status === 'recording'
        ? 'Sedang merekam... transkrip muncul setiap ±10 detik.'
        : 'Belum ada transkrip. Klik Start untuk mulai merekam rapat Zoom.';
    transcriptElement.append(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'transcript-entry';

    const meta = document.createElement('span');
    meta.className = 'transcript-meta';
    meta.textContent = formatChunkMeta(entry);

    const text = document.createElement('p');
    text.className = 'transcript-text';
    text.textContent = entry.text;

    row.append(meta, text);
    fragment.append(row);
  }
  transcriptElement.append(fragment);

  if (scrollToBottom) {
    transcriptElement.scrollTop = transcriptElement.scrollHeight;
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderInline(value: string): string {
  return escapeHtml(value)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>');
}

function renderMarkdown(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const html: string[] = [];
  let paragraphLines: string[] = [];
  let listItems: string[] = [];
  let listType: 'ul' | 'ol' | null = null;

  const flushParagraph = (): void => {
    if (paragraphLines.length === 0) {
      return;
    }
    html.push(`<p>${renderInline(paragraphLines.join(' '))}</p>`);
    paragraphLines = [];
  };

  const flushList = (): void => {
    if (listType && listItems.length > 0) {
      html.push(`<${listType}>${listItems.join('')}</${listType}>`);
    }
    listItems = [];
    listType = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (!line) {
      flushParagraph();
      flushList();
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1].length;
      html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      continue;
    }

    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      flushParagraph();
      if (listType && listType !== 'ul') {
        flushList();
      }
      listType = 'ul';
      const content = bullet[1];
      const task = /^\[([ xX])\]\s+(.*)$/.exec(content);
      if (task) {
        const checked = task[1].toLowerCase() === 'x';
        const box = checked ? '☑' : '☐';
        listItems.push(
          `<li class="task-item"><span class="task-box">${box}</span>${renderInline(task[2])}</li>`,
        );
      } else {
        listItems.push(`<li>${renderInline(content)}</li>`);
      }
      continue;
    }

    const numbered = /^\d+[.)]\s+(.*)$/.exec(line);
    if (numbered) {
      flushParagraph();
      if (listType && listType !== 'ol') {
        flushList();
      }
      listType = 'ol';
      listItems.push(`<li>${renderInline(numbered[1])}</li>`);
      continue;
    }

    if (/^([-*_])\1{2,}$/.test(line.replace(/\s+/g, ''))) {
      flushParagraph();
      flushList();
      html.push('<hr />');
      continue;
    }

    flushList();
    paragraphLines.push(line);
  }

  flushParagraph();
  flushList();
  return html.join('\n');
}

function renderSummary(): void {
  const hasSummary = summaryMarkdown.trim().length > 0;
  summaryElement.hidden = !hasSummary;
  summaryEmpty.hidden = hasSummary;
  downloadButton.disabled = !hasSummary;

  if (hasSummary) {
    summaryElement.innerHTML = renderMarkdown(summaryMarkdown);
  } else {
    summaryElement.replaceChildren();
  }
}

function renderState(): void {
  const status = currentState.status;
  const active = isActiveStatus(status);
  const hasTranscriptText = entries.some((entry) => entry.text.trim().length > 0);

  statusText.textContent = STATUS_LABELS[status];
  statusDot.className = `status-dot ${status === 'idle' ? '' : status}`.trim();

  startButton.disabled = actionPending || !backendOnline || active;
  startButton.title = !backendOnline
    ? 'Backend offline. Jalankan backend di 127.0.0.1:8000 terlebih dahulu.'
    : active
      ? 'Perekaman sedang berlangsung.'
      : 'Mulai merekam audio tab Zoom aktif.';
  stopButton.disabled = actionPending || status !== 'recording';
  languageSelect.disabled = actionPending || active;

  if (active) {
    languageSelect.value = currentState.language;
  }

  const errorText = uiError ?? currentState.error;
  errorBanner.hidden = !errorText;
  errorBanner.textContent = errorText ?? '';

  chunkWarning.hidden = !currentState.lastChunkError;
  chunkWarning.textContent = currentState.lastChunkError
    ? `Peringatan chunk: ${currentState.lastChunkError}`
    : '';

  chunkCount.textContent = `${entries.length} chunk`;

  const generating = isGeneratingSummary;
  summarizeButton.disabled =
    generating ||
    !backendOnline ||
    !opencodeAvailable ||
    active ||
    actionPending ||
    !hasTranscriptText;
  summarizeButton.textContent = generating
    ? 'Menyusun notulensi...'
    : 'Generate Notulensi';
  summarizeButton.title = !backendOnline
    ? 'Backend offline.'
    : !opencodeAvailable
      ? 'OpenCode CLI tidak ditemukan di PATH. Pasang OpenCode atau atur OPENCODE_BIN.'
      : active
        ? 'Hentikan perekaman sebelum membuat notulensi.'
        : hasTranscriptText
          ? 'Kirim seluruh transkrip ke OpenCode CLI untuk diringkas.'
          : 'Belum ada transkrip.';

  summarizeError.hidden = !summarizeErrorText;
  summarizeError.textContent = summarizeErrorText ?? '';

  updateTimer();
  renderTranscript(false);
}

async function checkBackendHealth(): Promise<void> {
  if (healthCheckInFlight) {
    return;
  }
  healthCheckInFlight = true;

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 3_000);

  try {
    const response = await fetch(`${BACKEND_URL}/health`, {
      method: 'GET',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload: unknown = await response.json();
    if (
      !isRecord(payload) ||
      (payload.status !== 'ok' && payload.status !== 'degraded')
    ) {
      throw new Error('Status backend tidak sehat.');
    }

    backendOnline = true;
    opencodeAvailable = payload.opencode_available === true;
    const whisperModel =
      typeof payload.whisper_model === 'string' ? payload.whisper_model : '-';

    if (opencodeAvailable) {
      backendBadge.className = 'badge badge-online';
      backendBadge.title = `Backend aktif di ${BACKEND_URL}; OpenCode CLI siap dipakai.`;
      backendText.textContent = `Online · Whisper ${whisperModel} · OpenCode siap`;
    } else {
      backendBadge.className = 'badge badge-warning';
      const opencodeBin =
        typeof payload.opencode_bin === 'string' ? payload.opencode_bin : 'opencode';
      backendBadge.title = `Backend aktif di ${BACKEND_URL}, tetapi perintah '${opencodeBin}' tidak ditemukan di PATH. Pasang OpenCode atau atur OPENCODE_BIN.`;
      backendText.textContent = `Online · Whisper ${whisperModel} · OpenCode tidak ditemukan`;
    }
  } catch (error) {
    backendOnline = false;
    opencodeAvailable = false;
    backendBadge.className = 'badge badge-offline';
    backendBadge.title = `Tidak dapat terhubung ke ${BACKEND_URL}: ${errorMessage(error)}`;
    backendText.textContent = 'Backend offline';
  } finally {
    window.clearTimeout(timeoutId);
    healthCheckInFlight = false;
    renderState();
  }
}

function applyState(next: RecordingState): void {
  currentState = next;
  if (isActiveStatus(next.status)) {
    languageSelect.value = next.language;
  }
  renderState();
}

function resetTranscript(): void {
  entries = [];
  summaryMarkdown = '';
  summarizeErrorText = null;
  lastTranscriptSignature = '';
  renderTranscript(false);
  renderSummary();
  renderState();
}

function addTranscriptEntry(entry: TranscriptEntry): void {
  if (entries.some((existing) => existing.id === entry.id)) {
    return;
  }
  entries = [...entries, entry];
  currentState = { ...currentState, chunksReceived: entries.length };
  if (summaryMarkdown) {
    summaryMarkdown = '';
    renderSummary();
  }
  renderTranscript(true);
  renderState();
}

chrome.runtime.onMessage.addListener((message: unknown) => {
  if (!isRecord(message) || typeof message.type !== 'string') {
    return undefined;
  }

  if (message.type === 'STATE_UPDATE') {
    const next = normalizeState(message.state);
    if (next) {
      uiError = null;
      applyState(next);
    }
    return undefined;
  }

  if (message.type === 'TRANSCRIPT_RESET') {
    resetTranscript();
    return undefined;
  }

  if (message.type === 'TRANSCRIPT_CHUNK') {
    const entry = normalizeEntry(message.entry);
    if (entry) {
      addTranscriptEntry(entry);
    }
    return undefined;
  }

  return undefined;
});

async function handleStartClick(): Promise<void> {
  if (actionPending) {
    return;
  }
  actionPending = true;
  uiError = null;
  summarizeErrorText = null;
  renderState();

  const language: Language = languageSelect.value === 'en' ? 'en' : 'id';

  try {
    const response = await sendToBackground<ActionResponse>({
      type: 'START_RECORDING',
      language,
    });
    if (!response?.ok) {
      uiError = response?.error ?? 'Gagal memulai perekaman.';
      void checkBackendHealth();
    }
  } catch (error) {
    uiError = errorMessage(error);
    void checkBackendHealth();
  } finally {
    actionPending = false;
    renderState();
  }
}

async function handleStopClick(): Promise<void> {
  if (actionPending) {
    return;
  }
  actionPending = true;
  uiError = null;
  renderState();

  try {
    const response = await sendToBackground<ActionResponse>({
      type: 'STOP_RECORDING',
    });
    if (!response?.ok) {
      uiError = response?.error ?? 'Gagal menghentikan perekaman.';
    }
  } catch (error) {
    uiError = errorMessage(error);
  } finally {
    actionPending = false;
    renderState();
  }
}

async function handleSummarizeClick(): Promise<void> {
  if (isGeneratingSummary) {
    return;
  }

  const transcript = entries
    .map((entry) => entry.text.trim())
    .filter((text) => text.length > 0)
    .join('\n')
    .trim();

  if (!transcript) {
    summarizeErrorText = 'Belum ada transkrip yang dapat diringkas.';
    renderState();
    return;
  }

  isGeneratingSummary = true;
  summarizeErrorText = null;
  renderState();

  const controller = new AbortController();
  const timeoutId = window.setTimeout(
    () => controller.abort(),
    SUMMARY_TIMEOUT_MS,
  );

  try {
    const response = await fetch(`${BACKEND_URL}/summarize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transcript }),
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
      let detail = responseText.trim() || `HTTP ${response.status}`;
      if (isRecord(payload)) {
        if (typeof payload.detail === 'string') {
          detail = payload.detail;
        } else if (typeof payload.error === 'string') {
          detail = payload.error;
        }
      }
      throw new Error(`Backend menolak permintaan (${response.status}): ${detail}`);
    }

    if (!isRecord(payload) || typeof payload.markdown !== 'string') {
      throw new Error('Respons backend tidak berisi Markdown notulensi.');
    }

    summaryMarkdown = payload.markdown.trim();
    if (!summaryMarkdown) {
      throw new Error('Backend mengembalikan notulensi kosong.');
    }

    renderSummary();
    summaryElement.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      summarizeErrorText =
        'Permintaan notulensi melebihi batas waktu 5 menit. Periksa Ollama lalu coba lagi.';
    } else if (error instanceof TypeError) {
      summarizeErrorText = `Tidak dapat terhubung ke backend di ${BACKEND_URL}: ${error.message}`;
    } else {
      summarizeErrorText = errorMessage(error);
    }
    void checkBackendHealth();
  } finally {
    window.clearTimeout(timeoutId);
    isGeneratingSummary = false;
    renderState();
  }
}

function handleDownloadClick(): void {
  if (!summaryMarkdown.trim()) {
    return;
  }
  const blob = new Blob([summaryMarkdown, '\n'], {
    type: 'text/markdown;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, '0');
  const filename = `notulensi-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(
    now.getDate(),
  )}-${pad(now.getHours())}${pad(now.getMinutes())}.md`;

  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function handleLanguageChange(): void {
  const language: Language = languageSelect.value === 'en' ? 'en' : 'id';
  chrome.storage.local.set({ [PREFERRED_LANGUAGE_KEY]: language }).catch(() => {
    // Penyimpanan preferensi bersifat opsional.
  });
}

async function initialize(): Promise<void> {
  startButton.disabled = true;
  stopButton.disabled = true;
  summarizeButton.disabled = true;
  renderState();

  try {
    const stored = await chrome.storage.local.get(PREFERRED_LANGUAGE_KEY);
    if (stored[PREFERRED_LANGUAGE_KEY] === 'en') {
      languageSelect.value = 'en';
    } else {
      languageSelect.value = 'id';
    }
  } catch {
    languageSelect.value = 'id';
  }

  try {
    const response = await sendToBackground<GetStateResponse>({
      type: 'GET_STATE',
    });
    if (response?.ok) {
      const next = normalizeState(response.state);
      if (next) {
        currentState = next;
        if (isActiveStatus(next.status)) {
          languageSelect.value = next.language;
        }
      }
      if (Array.isArray(response.transcript)) {
        entries = response.transcript
          .map((entry) => normalizeEntry(entry))
          .filter((entry): entry is TranscriptEntry => entry !== null);
        currentState = { ...currentState, chunksReceived: entries.length };
      }
    } else if (response && !response.ok) {
      uiError = response.error ?? 'Gagal memuat state dari background.';
    }
  } catch (error) {
    uiError = errorMessage(error);
  }

  lastTranscriptSignature = '';
  renderState();
  renderTranscript(true);

  await checkBackendHealth();
  window.setInterval(() => void checkBackendHealth(), HEALTH_POLL_INTERVAL_MS);
  window.setInterval(updateTimer, 500);
}

startButton.addEventListener('click', () => void handleStartClick());
stopButton.addEventListener('click', () => void handleStopClick());
languageSelect.addEventListener('change', handleLanguageChange);
summarizeButton.addEventListener('click', () => void handleSummarizeClick());
downloadButton.addEventListener('click', handleDownloadClick);

void initialize();
