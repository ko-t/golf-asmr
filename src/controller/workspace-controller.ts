import { createAudioIngestion } from '../audio/audio-ingestion';
import { createShotDetector } from '../audio/shot-detector';
import { createTrackAssembler } from '../audio/track-assembler';
import {
  DEFAULT_THRESHOLD_LEVEL,
  type AudioIngestion,
  type AudioProcessingErrorCode,
  type ShotDetector,
  type TrackAssembler,
} from '../types/audio';
import type {
  WorkspaceSession,
  WorkspaceSessionListener,
  WorkspaceViewCallbacks,
} from '../types/workspace';

export const UNEXPECTED_ERROR_MESSAGE =
  '処理中に予期せぬエラーが発生しました。別の音声ファイルでやり直すか、ページを再読み込みしてください。';

export interface WorkspaceControllerDeps {
  audioIngestion?: AudioIngestion;
  shotDetector?: ShotDetector;
  trackAssembler?: TrackAssembler;
  yieldToPaint?: () => Promise<void>;
}

let sessionSequence = 0;

function defaultYieldToPaint(): Promise<void> {
  return new Promise((resolve) => {
    const scheduleMacrotask = (): void => {
      setTimeout(resolve, 0);
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(scheduleMacrotask);
    } else {
      scheduleMacrotask();
    }
  });
}

function clampThreshold(level: number): number {
  if (!Number.isFinite(level)) {
    return DEFAULT_THRESHOLD_LEVEL;
  }
  return Math.min(100, Math.max(1, Math.round(level)));
}

export class WorkspaceController implements WorkspaceViewCallbacks {
  private readonly audioIngestion: AudioIngestion;
  private readonly shotDetector: ShotDetector;
  private readonly trackAssembler: TrackAssembler;
  private readonly yieldToPaint: () => Promise<void>;

  private readonly listeners = new Set<WorkspaceSessionListener>();
  private session: WorkspaceSession;
  private selectedFile: File | null = null;
  private isProcessing = false;
  private isDisposed = false;
  private disposalGeneration = 0;

  constructor(deps: WorkspaceControllerDeps = {}) {
    this.audioIngestion = deps.audioIngestion ?? createAudioIngestion();
    this.shotDetector = deps.shotDetector ?? createShotDetector();
    this.trackAssembler = deps.trackAssembler ?? createTrackAssembler();
    this.yieldToPaint = deps.yieldToPaint ?? defaultYieldToPaint;

    const isBrowserSupported = typeof AudioContext !== 'undefined';
    sessionSequence += 1;

    this.session = {
      sessionId: `ws-${Date.now()}-${sessionSequence}`,
      uiState: 'idle',
      thresholdLevel: DEFAULT_THRESHOLD_LEVEL,
      hasGeneratedOnce: false,
      sourceAudio: null,
      shotTrack: null,
      playbackObjectUrl: null,
      activeErrorCode: null,
      activeErrorMessage: null,
      isBrowserSupported,
    };
  }

  getSession = (): WorkspaceSession => {
    return this.session;
  };

  subscribe = (listener: WorkspaceSessionListener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  onFilesSelected = (files: FileList | File[]): void => {
    if (this.isDisposed || !this.session.isBrowserSupported || this.isProcessing) {
      return;
    }

    const fileArray = Array.from(files);
    if (fileArray.length === 0) {
      return;
    }

    this.revokePlaybackUrl();
    this.audioIngestion.clearCache();

    const validated = this.audioIngestion.validateFileList(fileArray);
    if (!validated.ok) {
      this.selectedFile = null;
      this.updateSession({
        uiState: 'error',
        sourceAudio: null,
        shotTrack: null,
        playbackObjectUrl: null,
        hasGeneratedOnce: false,
        activeErrorCode: validated.error.code,
        activeErrorMessage: validated.error.message,
      });
      return;
    }

    this.selectedFile = fileArray[0];
    this.updateSession({
      uiState: 'ready',
      sourceAudio: validated.value,
      shotTrack: null,
      playbackObjectUrl: null,
      hasGeneratedOnce: false,
      activeErrorCode: null,
      activeErrorMessage: null,
    });
  };

  onThresholdChange = (level: number): void => {
    if (this.isDisposed || !this.session.isBrowserSupported || this.isProcessing) {
      return;
    }

    const nextLevel = clampThreshold(level);
    if (nextLevel === this.session.thresholdLevel) {
      return;
    }

    this.updateSession({ thresholdLevel: nextLevel });
  };

  onGenerateRequested = async (): Promise<void> => {
    if (
      this.isDisposed ||
      !this.session.isBrowserSupported ||
      this.isProcessing ||
      this.selectedFile === null ||
      this.session.sourceAudio === null
    ) {
      return;
    }

    if (
      this.session.uiState !== 'ready' &&
      this.session.uiState !== 'completed' &&
      this.session.uiState !== 'empty'
    ) {
      return;
    }

    const file = this.selectedFile;
    const source = this.session.sourceAudio;
    const thresholdLevel = this.session.thresholdLevel;
    const runGeneration = this.disposalGeneration;
    const isStale = (): boolean => this.isDisposed || runGeneration !== this.disposalGeneration;

    this.isProcessing = true;
    this.revokePlaybackUrl();
    this.updateSession({
      uiState: 'processing',
      shotTrack: null,
      playbackObjectUrl: null,
      activeErrorCode: null,
      activeErrorMessage: null,
    });

    try {
      await this.yieldToPaint();
      if (isStale()) {
        return;
      }

      const decodedResult = await this.audioIngestion.decodeOrGetCached(file, source);
      if (isStale()) {
        this.audioIngestion.clearCache();
        return;
      }
      if (!decodedResult.ok) {
        this.transitionToError(decodedResult.error.code, decodedResult.error.message);
        return;
      }

      const detectedResult = await this.shotDetector.detectShots(
        decodedResult.value,
        thresholdLevel
      );
      if (isStale()) {
        this.audioIngestion.clearCache();
        return;
      }
      if (!detectedResult.ok) {
        this.transitionToError(detectedResult.error.code, detectedResult.error.message);
        return;
      }

      if (detectedResult.value.length === 0) {
        this.revokePlaybackUrl();
        this.updateSession({
          uiState: 'empty',
          shotTrack: null,
          playbackObjectUrl: null,
          hasGeneratedOnce: true,
          activeErrorCode: null,
          activeErrorMessage: null,
        });
        return;
      }

      const assembledResult = await this.trackAssembler.assembleTrack(
        decodedResult.value,
        detectedResult.value,
        source
      );
      if (isStale()) {
        this.audioIngestion.clearCache();
        return;
      }
      if (!assembledResult.ok) {
        this.transitionToError(assembledResult.error.code, assembledResult.error.message);
        return;
      }

      this.revokePlaybackUrl();
      const nextUrl = URL.createObjectURL(assembledResult.value.wavBlob);
      if (isStale()) {
        URL.revokeObjectURL(nextUrl);
        return;
      }

      this.updateSession({
        uiState: 'completed',
        shotTrack: assembledResult.value,
        playbackObjectUrl: nextUrl,
        hasGeneratedOnce: true,
        activeErrorCode: null,
        activeErrorMessage: null,
      });
    } catch (err) {
      console.error(err);
      if (!isStale()) {
        this.transitionToError('PROCESSING_FAILED', UNEXPECTED_ERROR_MESSAGE);
      }
    } finally {
      this.isProcessing = false;
    }
  };

  reactivate = (): void => {
    this.isDisposed = false;
  };

  onDispose = (): void => {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;
    this.disposalGeneration += 1;
    this.revokePlaybackUrl();
    this.audioIngestion.clearCache();
    this.selectedFile = null;
  };

  private transitionToError(code: AudioProcessingErrorCode, message: string): void {
    this.revokePlaybackUrl();
    this.audioIngestion.clearCache();
    this.selectedFile = null;
    this.updateSession({
      uiState: 'error',
      sourceAudio: null,
      shotTrack: null,
      playbackObjectUrl: null,
      hasGeneratedOnce: false,
      activeErrorCode: code,
      activeErrorMessage: message,
    });
  }

  private revokePlaybackUrl(): void {
    const currentUrl = this.session.playbackObjectUrl;
    if (currentUrl !== null) {
      URL.revokeObjectURL(currentUrl);
      this.session = {
        ...this.session,
        playbackObjectUrl: null,
      };
    }
  }

  private updateSession(patch: Partial<WorkspaceSession>): void {
    this.session = {
      ...this.session,
      ...patch,
    };
    for (const listener of this.listeners) {
      listener(this.session);
    }
  }
}

export function createWorkspaceController(deps?: WorkspaceControllerDeps): WorkspaceController {
  return new WorkspaceController(deps);
}
