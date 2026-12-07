export const MAX_FILE_SIZE_BYTES = 50_331_648;
export const PRE_SHOT_SECONDS = 1.0;
export const POST_SHOT_SECONDS = 2.0;
export const GAP_SILENCE_SECONDS = 0.3;
export const FADE_DURATION_MS = 10;
export const DEFAULT_THRESHOLD_LEVEL = 30;
export const FALLBACK_BASENAME = 'shot-track';

export type Result<T, E = AudioProcessingError> = { ok: true; value: T } | { ok: false; error: E };

export type AudioProcessingErrorCode =
  | 'MULTIPLE_FILES'
  | 'EMPTY_FILE'
  | 'FILE_TOO_LARGE'
  | 'DECODE_FAILED'
  | 'ZERO_DURATION'
  | 'UNSUPPORTED_BROWSER'
  | 'PROCESSING_FAILED';

export interface AudioProcessingError {
  code: AudioProcessingErrorCode;
  message: string;
  cause?: unknown;
}

export interface SourceAudio {
  sourceAudioId: string;
  originalFileName: string;
  sanitizedBaseName: string;
  fileSizeBytes: number;
  mimeType: string;
}

export interface DecodedAudio {
  decodedAudioId: string;
  sourceAudioId: string;
  sampleRateHz: number;
  channelCount: number;
  durationSeconds: number;
  pcmChannels: Float32Array[];
}

export interface ShotSegment {
  segmentId: string;
  peakTimestampSeconds: number;
  startSeconds: number;
  endSeconds: number;
  thresholdLevel: number;
}

export interface ShotTrack {
  trackId: string;
  downloadFileName: string;
  durationSeconds: number;
  segmentCount: number;
  wavByteLength: number;
  wavBlob: Blob;
}

export interface ShotDetectorOptions {
  preShotSeconds?: number;
  postShotSeconds?: number;
}

export interface TrackAssemblerOptions {
  gapSilenceSeconds?: number;
  fadeDurationMs?: number;
}

export interface AudioIngestion {
  validateFileList(files: readonly File[]): Result<SourceAudio, AudioProcessingError>;
  decodeOrGetCached(
    file: File,
    source: SourceAudio
  ): Promise<Result<DecodedAudio, AudioProcessingError>>;
  clearCache(): void;
}

export interface ShotDetector {
  detectShots(
    decoded: DecodedAudio,
    thresholdLevel: number,
    options?: ShotDetectorOptions
  ): Promise<Result<ShotSegment[], AudioProcessingError>>;
}

export interface TrackAssembler {
  assembleTrack(
    decoded: DecodedAudio,
    segments: ShotSegment[],
    source: SourceAudio,
    options?: TrackAssemblerOptions
  ): Promise<Result<ShotTrack, AudioProcessingError>>;
}
