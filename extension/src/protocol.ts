export const BACKEND_URL = 'http://127.0.0.1:8000';
export const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';
export const CHUNK_INTERVAL_MS = 10_000;

export type Language = 'id' | 'en';

export type RecordingStatus =
  | 'idle'
  | 'starting'
  | 'recording'
  | 'stopping'
  | 'error';

export type OffscreenStatus = 'recording' | 'stopping' | 'idle' | 'error';

export interface RecordingState {
  status: RecordingStatus;
  language: Language;
  tabId: number | null;
  tabTitle: string | null;
  startedAt: number | null;
  error: string | null;
  lastChunkError: string | null;
  chunksReceived: number;
}

export interface TranscriptEntry {
  id: string;
  text: string;
  chunkIndex: number;
  startedAt: number | null;
  durationMs: number | null;
  receivedAt: number;
}

export interface StartRecordingMessage {
  type: 'START_RECORDING';
  language: Language;
  tabId?: number;
}

export interface StopRecordingMessage {
  type: 'STOP_RECORDING';
}

export interface GetStateMessage {
  type: 'GET_STATE';
}

export type SidepanelCommand =
  | StartRecordingMessage
  | StopRecordingMessage
  | GetStateMessage;

export interface ActionResponse {
  ok: boolean;
  error?: string;
}

export interface GetStateResponse extends ActionResponse {
  state: RecordingState;
  transcript: TranscriptEntry[];
}

export interface StateUpdateMessage {
  type: 'STATE_UPDATE';
  state: RecordingState;
}

export interface TranscriptResetMessage {
  type: 'TRANSCRIPT_RESET';
}

export interface TranscriptChunkMessage {
  type: 'TRANSCRIPT_CHUNK';
  entry: TranscriptEntry;
}

export interface OffscreenStartMessage {
  type: 'OFFSCREEN_START';
  streamId: string;
  language: Language;
  chunkIntervalMs: number;
}

export interface OffscreenStopMessage {
  type: 'OFFSCREEN_STOP';
}

export type OffscreenCommand = OffscreenStartMessage | OffscreenStopMessage;

export interface OffscreenStateMessage {
  type: 'OFFSCREEN_STATE';
  status: OffscreenStatus;
  startedAt: number | null;
  error: string | null;
}

export interface OffscreenTranscriptMessage {
  type: 'TRANSCRIPT_CHUNK';
  chunkIndex: number;
  text: string;
  startedAt: number;
  durationMs: number;
}

export interface OffscreenChunkErrorMessage {
  type: 'CHUNK_ERROR';
  chunkIndex: number;
  message: string;
}

export type OffscreenEvent =
  | OffscreenStateMessage
  | OffscreenTranscriptMessage
  | OffscreenChunkErrorMessage;

export const DEFAULT_STATE: RecordingState = {
  status: 'idle',
  language: 'id',
  tabId: null,
  tabTitle: null,
  startedAt: null,
  error: null,
  lastChunkError: null,
  chunksReceived: 0,
};

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string' && error.trim()) {
    return error;
  }
  return 'Terjadi kesalahan yang tidak diketahui.';
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function isLanguage(value: unknown): value is Language {
  return value === 'id' || value === 'en';
}
