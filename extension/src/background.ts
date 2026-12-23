import {
  CHUNK_INTERVAL_MS,
  DEFAULT_STATE,
  OFFSCREEN_DOCUMENT_PATH,
  errorMessage,
  isLanguage,
  isRecord,
  type ActionResponse,
  type GetStateResponse,
  type Language,
  type OffscreenCommand,
  type OffscreenStateMessage,
  type RecordingState,
  type StateUpdateMessage,
  type TranscriptChunkMessage,
  type TranscriptEntry,
  type TranscriptResetMessage,
} from './protocol';

const STATE_STORAGE_KEY = 'zoomNotulensi.state';
const TRANSCRIPT_STORAGE_KEY = 'zoomNotulensi.transcript';
const OFFSCREEN_URL = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);

let state: RecordingState = { ...DEFAULT_STATE };
let transcript: TranscriptEntry[] = [];
let initPromise: Promise<void> | null = null;
let closingDocument: Promise<void> | null = null;

function chromeErrorMessage(error: unknown): string {
  const message = errorMessage(error);
  return message.replace(/^Error:\s*/, '');
}

async function persistState(): Promise<void> {
  try {
    await chrome.storage.session.set({ [STATE_STORAGE_KEY]: state });
  } catch (error) {
    console.warn('Gagal menyimpan state sesi:', error);
  }
}

async function persistTranscript(): Promise<void> {
  try {
    await chrome.storage.session.set({ [TRANSCRIPT_STORAGE_KEY]: transcript });
  } catch (error) {
    console.warn('Gagal menyimpan transkrip sesi:', error);
  }
}

async function hasOffscreenDocument(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [OFFSCREEN_URL],
  });
  return contexts.length > 0;
}

async function reconcileSession(): Promise<void> {
  let exists = false;
  try {
    exists = await hasOffscreenDocument();
  } catch (error) {
    console.warn('Gagal memeriksa offscreen document:', error);
    return;
  }

  if (exists) {
    return;
  }

  if (state.status === 'recording' || state.status === 'starting') {
    state = {
      ...state,
      status: 'error',
      startedAt: null,
      error: 'Sesi perekaman sebelumnya terputus. Mulai ulang perekaman.',
    };
    await persistState();
  } else if (state.status === 'stopping') {
    state = {
      ...state,
      status: 'idle',
      startedAt: null,
      error: null,
      lastChunkError: null,
    };
    await persistState();
  }
}

async function loadSession(): Promise<void> {
  try {
    const stored = await chrome.storage.session.get([
      STATE_STORAGE_KEY,
      TRANSCRIPT_STORAGE_KEY,
    ]);
    const storedState = stored[STATE_STORAGE_KEY];
    if (isRecord(storedState)) {
      state = { ...DEFAULT_STATE, ...(storedState as Partial<RecordingState>) };
      if (!isLanguage(state.language)) {
        state.language = 'id';
      }
    }
    const storedTranscript = stored[TRANSCRIPT_STORAGE_KEY];
    if (Array.isArray(storedTranscript)) {
      transcript = storedTranscript.filter(
        (entry): entry is TranscriptEntry =>
          isRecord(entry) && typeof entry.text === 'string',
      );
      state.chunksReceived = transcript.length;
    }
  } catch (error) {
    console.warn('Gagal memuat state sesi:', error);
  }

  await reconcileSession();
}

function ensureInitialized(): Promise<void> {
  if (!initPromise) {
    initPromise = loadSession();
  }
  return initPromise;
}

function broadcast(
  message: StateUpdateMessage | TranscriptChunkMessage | TranscriptResetMessage,
): void {
  chrome.runtime.sendMessage(message).catch(() => {
    // Side panel mungkin sedang tertutup.
  });
}

function broadcastState(): void {
  broadcast({ type: 'STATE_UPDATE', state: { ...state } });
}

function markState(next: RecordingState): void {
  state = next;
  void persistState();
  broadcastState();
}

async function setupPanelBehavior(): Promise<void> {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (error) {
    console.warn('Gagal mengatur perilaku side panel:', error);
  }
}

async function ensureOffscreenDocument(): Promise<void> {
  if (closingDocument) {
    await closingDocument;
  }

  if (await hasOffscreenDocument()) {
    return;
  }

  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: [
        chrome.offscreen.Reason.USER_MEDIA,
        chrome.offscreen.Reason.AUDIO_PLAYBACK,
      ],
      justification:
        'Merekam audio tab Zoom dengan getUserMedia dan memutar audionya kembali ke pengguna.',
    });
  } catch (error) {
    const message = chromeErrorMessage(error);
    if (
      message.includes('Only a single offscreen document') ||
      message.includes('single offscreen')
    ) {
      return;
    }
    throw error;
  }
}

async function closeOffscreenDocument(): Promise<void> {
  if (closingDocument) {
    await closingDocument;
    return;
  }

  closingDocument = (async () => {
    try {
      if (await hasOffscreenDocument()) {
        await chrome.offscreen.closeDocument();
      }
    } catch (error) {
      const message = chromeErrorMessage(error);
      if (
        !message.includes('No current offscreen document') &&
        !message.includes('No offscreen')
      ) {
        console.warn('Gagal menutup offscreen document:', error);
      }
    }
  })();

  try {
    await closingDocument;
  } finally {
    closingDocument = null;
  }
}

function sendToOffscreen<T>(message: OffscreenCommand): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response: T) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new Error(lastError.message ?? 'Pesan ke offscreen gagal.'));
        return;
      }
      resolve(response);
    });
  });
}

function isZoomUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'zoom.us' || parsed.hostname.endsWith('.zoom.us'))
    );
  } catch {
    return false;
  }
}

function getTabMediaStreamId(tabId: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId(
      { targetTabId: tabId },
      (streamId: string) => {
        const lastError = chrome.runtime.lastError;
        if (lastError) {
          reject(
            new Error(lastError.message ?? 'Gagal mendapatkan stream ID tab.'),
          );
          return;
        }
        if (!streamId) {
          reject(new Error('Stream ID tab kosong.'));
          return;
        }
        resolve(streamId);
      },
    );
  });
}

async function resolveTargetTab(tabId?: number): Promise<chrome.tabs.Tab> {
  if (typeof tabId === 'number') {
    return chrome.tabs.get(tabId);
  }
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab) {
    throw new Error('Tidak ada tab aktif yang dapat direkam.');
  }
  return tab;
}

async function handleStart(message: Record<string, unknown>): Promise<ActionResponse> {
  await ensureInitialized();

  if (
    state.status === 'starting' ||
    state.status === 'recording' ||
    state.status === 'stopping'
  ) {
    return {
      ok: false,
      error: 'Perekaman sedang berlangsung. Hentikan dulu sebelum memulai lagi.',
    };
  }

  const language: Language = isLanguage(message.language) ? message.language : 'id';
  const requestedTabId =
    typeof message.tabId === 'number' ? message.tabId : undefined;

  let tab: chrome.tabs.Tab;
  try {
    tab = await resolveTargetTab(requestedTabId);
  } catch (error) {
    return { ok: false, error: `Gagal menemukan tab tujuan: ${chromeErrorMessage(error)}` };
  }

  if (typeof tab.id !== 'number') {
    return { ok: false, error: 'Tab aktif tidak memiliki ID yang valid.' };
  }

  const tabUrl = tab.url ?? tab.pendingUrl;
  if (tabUrl && !isZoomUrl(tabUrl)) {
    return {
      ok: false,
      error: 'Tab aktif bukan halaman Zoom (https://*.zoom.us). Buka rapat Zoom di tab aktif lalu coba lagi.',
    };
  }

  const tabId = tab.id;
  transcript = [];
  state = {
    ...DEFAULT_STATE,
    status: 'starting',
    language,
    tabId,
    tabTitle: tab.title ?? null,
  };
  await Promise.all([
    persistState(),
    chrome.storage.session.set({ [TRANSCRIPT_STORAGE_KEY]: transcript }).catch(() => undefined),
  ]);
  broadcastState();
  broadcast({ type: 'TRANSCRIPT_RESET' });

  try {
    await ensureOffscreenDocument();
    const streamId = await getTabMediaStreamId(tabId);

    const response = await sendToOffscreen<ActionResponse>({
      type: 'OFFSCREEN_START',
      streamId,
      language,
      chunkIntervalMs: CHUNK_INTERVAL_MS,
    });

    if (!response?.ok) {
      throw new Error(response?.error ?? 'Offscreen document gagal memulai perekaman.');
    }

    return { ok: true };
  } catch (error) {
    const messageText =
      state.status === 'error' && state.error
        ? state.error
        : chromeErrorMessage(error);
    await closeOffscreenDocument();
    markState({
      ...state,
      status: 'error',
      startedAt: null,
      error: messageText,
    });
    return { ok: false, error: messageText };
  }
}

async function handleStop(): Promise<ActionResponse> {
  await ensureInitialized();

  if (state.status === 'idle' || state.status === 'error') {
    return { ok: true };
  }
  if (state.status === 'stopping') {
    return { ok: true };
  }
  if (state.status === 'starting') {
    return { ok: false, error: 'Perekaman masih dimulai. Tunggu sebentar lalu coba lagi.' };
  }

  markState({ ...state, status: 'stopping' });

  try {
    if (!(await hasOffscreenDocument())) {
      await closeOffscreenDocument();
      markState({
        ...state,
        status: 'idle',
        startedAt: null,
        error: null,
        lastChunkError: null,
      });
      return { ok: true };
    }

    const response = await sendToOffscreen<ActionResponse>({
      type: 'OFFSCREEN_STOP',
    });
    if (!response?.ok) {
      throw new Error(response?.error ?? 'Offscreen document gagal berhenti.');
    }
    return { ok: true };
  } catch (error) {
    const detail = chromeErrorMessage(error);
    await closeOffscreenDocument();
    markState({
      ...state,
      status: 'error',
      startedAt: null,
      error: `Gagal menghentikan perekaman: ${detail}`,
    });
    return { ok: false, error: `Gagal menghentikan perekaman: ${detail}` };
  }
}

async function handleOffscreenState(message: OffscreenStateMessage): Promise<void> {
  await ensureInitialized();

  if (message.status === 'recording') {
    markState({
      ...state,
      status: 'recording',
      startedAt:
        typeof message.startedAt === 'number' ? message.startedAt : Date.now(),
      error: null,
      lastChunkError: null,
    });
    return;
  }

  if (message.status === 'stopping') {
    if (state.status !== 'stopping') {
      markState({ ...state, status: 'stopping' });
    }
    return;
  }

  if (message.status === 'error') {
    await closeOffscreenDocument();
    markState({
      ...state,
      status: 'error',
      startedAt: null,
      error: message.error ?? 'Perekaman gagal karena kesalahan pada offscreen document.',
    });
    return;
  }

  await closeOffscreenDocument();
  markState({
    ...state,
    status: 'idle',
    startedAt: null,
    error: null,
    lastChunkError: null,
  });
}

async function handleTranscriptChunk(message: Record<string, unknown>): Promise<void> {
  await ensureInitialized();

  const text = typeof message.text === 'string' ? message.text.trim() : '';
  const chunkIndex =
    typeof message.chunkIndex === 'number' ? message.chunkIndex : transcript.length + 1;

  state = {
    ...state,
    lastChunkError: null,
  };

  if (text) {
    const entry: TranscriptEntry = {
      id: `${Date.now()}-${chunkIndex}-${Math.random().toString(36).slice(2, 8)}`,
      text,
      chunkIndex,
      startedAt:
        typeof message.startedAt === 'number' ? message.startedAt : null,
      durationMs:
        typeof message.durationMs === 'number' ? message.durationMs : null,
      receivedAt: Date.now(),
    };
    transcript = [...transcript, entry];
    state = { ...state, chunksReceived: transcript.length };
    await Promise.all([persistState(), persistTranscript()]);
    broadcast({ type: 'TRANSCRIPT_CHUNK', entry });
    broadcastState();
    return;
  }

  await persistState();
  broadcastState();
}

async function handleChunkError(message: Record<string, unknown>): Promise<void> {
  await ensureInitialized();

  const detail =
    typeof message.message === 'string' && message.message.trim()
      ? message.message.trim()
      : 'Gagal mentranskripsi salah satu chunk audio.';
  markState({ ...state, lastChunkError: detail });
}

async function handleGetState(): Promise<GetStateResponse> {
  await ensureInitialized();
  return {
    ok: true,
    state: { ...state },
    transcript: [...transcript],
  };
}

chrome.runtime.onMessage.addListener(
  (message: unknown, _sender, sendResponse: (response: unknown) => void) => {
    if (!isRecord(message) || typeof message.type !== 'string') {
      return undefined;
    }

    const type = message.type;

    if (type === 'START_RECORDING') {
      void handleStart(message)
        .then(sendResponse)
        .catch((error: unknown) => {
          sendResponse({ ok: false, error: chromeErrorMessage(error) });
        });
      return true;
    }

    if (type === 'STOP_RECORDING') {
      void handleStop()
        .then(sendResponse)
        .catch((error: unknown) => {
          sendResponse({ ok: false, error: chromeErrorMessage(error) });
        });
      return true;
    }

    if (type === 'GET_STATE') {
      void handleGetState()
        .then(sendResponse)
        .catch((error: unknown) => {
          sendResponse({ ok: false, error: chromeErrorMessage(error) });
        });
      return true;
    }

    if (type === 'OFFSCREEN_STATE') {
      void handleOffscreenState(message as unknown as OffscreenStateMessage);
      return undefined;
    }

    if (type === 'TRANSCRIPT_CHUNK') {
      void handleTranscriptChunk(message);
      return undefined;
    }

    if (type === 'CHUNK_ERROR') {
      void handleChunkError(message);
      return undefined;
    }

    return undefined;
  },
);

chrome.runtime.onInstalled.addListener(() => {
  void setupPanelBehavior();
});

chrome.runtime.onStartup.addListener(() => {
  void setupPanelBehavior();
});

void setupPanelBehavior();
void ensureInitialized();
