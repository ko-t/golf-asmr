import type { AudioProcessingError, ShotSegment } from '../types/audio';

export type WorkerRequest =
  | {
      kind: 'detect';
      channels: ArrayBuffer[];
      sampleRateHz: number;
      channelCount: number;
      durationSeconds: number;
      thresholdLevel: number;
      preShotSeconds: number;
      postShotSeconds: number;
    }
  | {
      kind: 'assemble';
      channels: ArrayBuffer[];
      sampleRateHz: number;
      channelCount: number;
      durationSeconds: number;
      segments: ShotSegment[];
      sanitizedBaseName: string;
      gapSilenceSeconds: number;
      fadeDurationMs: number;
    };

export type WorkerResponse =
  | {
      ok: true;
      kind: 'detect';
      segments: ShotSegment[];
      channels: ArrayBuffer[];
    }
  | {
      ok: true;
      kind: 'assemble';
      wavBuffer: ArrayBuffer;
      downloadFileName: string;
      durationSeconds: number;
      segmentCount: number;
      channels: ArrayBuffer[];
    }
  | {
      ok: false;
      error: AudioProcessingError;
      channels: ArrayBuffer[];
    };

export interface WorkerLike {
  onmessage: ((event: MessageEvent<WorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent | Event) => void) | null;
  onmessageerror: ((event: MessageEvent | Event) => void) | null;
  postMessage(message: WorkerRequest, transfer: Transferable[]): void;
  terminate(): void;
}
