import type { AudioProcessingErrorCode, ShotTrack, SourceAudio } from './audio';

export type UiState = 'idle' | 'ready' | 'processing' | 'completed' | 'empty' | 'error';

export interface WorkspaceSession {
  sessionId: string;
  uiState: UiState;
  thresholdLevel: number;
  hasGeneratedOnce: boolean;
  sourceAudio: SourceAudio | null;
  shotTrack: ShotTrack | null;
  playbackObjectUrl: string | null;
  activeErrorCode: AudioProcessingErrorCode | null;
  activeErrorMessage: string | null;
  isBrowserSupported: boolean;
}

export interface WorkspaceViewCallbacks {
  onFilesSelected(files: FileList | File[]): void;
  onThresholdChange(level: number): void;
  onGenerateRequested(): Promise<void>;
  onDispose(): void;
}

export type WorkspaceSessionListener = (session: WorkspaceSession) => void;
