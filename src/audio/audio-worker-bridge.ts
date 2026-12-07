import {
  FADE_DURATION_MS,
  GAP_SILENCE_SECONDS,
  POST_SHOT_SECONDS,
  PRE_SHOT_SECONDS,
  type AudioProcessingError,
  type DecodedAudio,
  type Result,
  type ShotDetectorOptions,
  type ShotSegment,
  type ShotTrack,
  type SourceAudio,
  type TrackAssemblerOptions,
} from '../types/audio';
import { detectShotsCore, validateDetectInput } from './shot-detection-core';
import { assembleTrackCore, validateAssembleInput } from './track-assembly-core';
import type { WorkerLike, WorkerRequest, WorkerResponse } from './worker-protocol';

export type WorkerFactory = () => WorkerLike;

let trackSequence = 0;

function createTrackId(): string {
  trackSequence += 1;
  return `trk-${Date.now()}-${trackSequence}`;
}

function resolveNonNegativeOrDefault(value: number | undefined, fallback: number): number {
  if (value !== undefined && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return fallback;
}

function resolveFadeDurationMs(value: number | undefined): number {
  if (value !== undefined && Number.isFinite(value)) {
    return Math.min(15, Math.max(5, value));
  }
  return FADE_DURATION_MS;
}

function createDefaultWorkerFactory(): WorkerFactory | null {
  if (typeof Worker === 'undefined') {
    return null;
  }
  return () =>
    new Worker(new URL('./audio-processing.worker.ts', import.meta.url), {
      type: 'module',
    }) as unknown as WorkerLike;
}

function rebindChannels(decoded: DecodedAudio, returnedChannels: readonly ArrayBuffer[]): void {
  for (let i = 0; i < returnedChannels.length && i < decoded.pcmChannels.length; i += 1) {
    decoded.pcmChannels[i] = new Float32Array(returnedChannels[i]);
  }
}

/**
 * Manages a lazily instantiated singleton Module Web Worker with a single in-flight
 * exclusive guard (SD-07) and Transferable round-trip rebinding (BR4.2, NFR2.3).
 *
 * When `Worker` is unavailable (e.g. Vitest / jsdom), asynchronously falls back to
 * the identical pure calculation cores.
 */
export class AudioWorkerBridge {
  private readonly workerFactory: WorkerFactory | null;
  private worker: WorkerLike | null = null;
  private inFlight = false;

  constructor(workerFactory?: WorkerFactory | null) {
    this.workerFactory = workerFactory === undefined ? createDefaultWorkerFactory() : workerFactory;
  }

  async detectShots(
    decoded: DecodedAudio,
    thresholdLevel: number,
    options?: ShotDetectorOptions
  ): Promise<Result<ShotSegment[], AudioProcessingError>> {
    if (this.inFlight) {
      return {
        ok: false,
        error: {
          code: 'PROCESSING_FAILED',
          message: '別の音声処理が実行中です。完了してからもう一度お試しください。',
        },
      };
    }

    const validationError = validateDetectInput(decoded);
    if (validationError !== null) {
      return { ok: false, error: validationError };
    }

    const preShotSeconds = resolveNonNegativeOrDefault(options?.preShotSeconds, PRE_SHOT_SECONDS);
    const postShotSeconds = resolveNonNegativeOrDefault(
      options?.postShotSeconds,
      POST_SHOT_SECONDS
    );

    if (this.workerFactory === null) {
      this.inFlight = true;
      try {
        await Promise.resolve();
        return detectShotsCore({
          pcmChannels: decoded.pcmChannels,
          sampleRateHz: decoded.sampleRateHz,
          channelCount: decoded.channelCount,
          durationSeconds: decoded.durationSeconds,
          thresholdLevel,
          preShotSeconds,
          postShotSeconds,
        });
      } finally {
        this.inFlight = false;
      }
    }

    const channels = decoded.pcmChannels.map((ch) => ch.buffer as ArrayBuffer);
    const request: WorkerRequest = {
      kind: 'detect',
      channels,
      sampleRateHz: decoded.sampleRateHz,
      channelCount: decoded.channelCount,
      durationSeconds: decoded.durationSeconds,
      thresholdLevel,
      preShotSeconds,
      postShotSeconds,
    };

    const response = await this.executeInWorker(decoded, request, channels);
    if (!response.ok) {
      return { ok: false, error: response.error };
    }
    if (response.kind !== 'detect') {
      return {
        ok: false,
        error: {
          code: 'PROCESSING_FAILED',
          message: '音声処理ワーカーから不正な応答を受信しました。',
        },
      };
    }

    return { ok: true, value: response.segments };
  }

  async assembleTrack(
    decoded: DecodedAudio,
    segments: ShotSegment[],
    source: SourceAudio,
    options?: TrackAssemblerOptions
  ): Promise<Result<ShotTrack, AudioProcessingError>> {
    if (this.inFlight) {
      return {
        ok: false,
        error: {
          code: 'PROCESSING_FAILED',
          message: '別の音声処理が実行中です。完了してからもう一度お試しください。',
        },
      };
    }

    const validationError = validateAssembleInput({
      pcmChannels: decoded.pcmChannels,
      sampleRateHz: decoded.sampleRateHz,
      channelCount: decoded.channelCount,
      durationSeconds: decoded.durationSeconds,
      segments,
    });
    if (validationError !== null) {
      return { ok: false, error: validationError };
    }

    const gapSilenceSeconds = resolveNonNegativeOrDefault(
      options?.gapSilenceSeconds,
      GAP_SILENCE_SECONDS
    );
    const fadeDurationMs = resolveFadeDurationMs(options?.fadeDurationMs);

    if (this.workerFactory === null) {
      this.inFlight = true;
      try {
        await Promise.resolve();
        const result = assembleTrackCore({
          pcmChannels: decoded.pcmChannels,
          sampleRateHz: decoded.sampleRateHz,
          channelCount: decoded.channelCount,
          durationSeconds: decoded.durationSeconds,
          segments,
          sanitizedBaseName: source.sanitizedBaseName,
          gapSilenceSeconds,
          fadeDurationMs,
        });
        if (!result.ok) {
          return result;
        }
        return {
          ok: true,
          value: {
            trackId: createTrackId(),
            downloadFileName: result.value.downloadFileName,
            durationSeconds: result.value.durationSeconds,
            segmentCount: result.value.segmentCount,
            wavByteLength: result.value.wavByteLength,
            wavBlob: new Blob([result.value.wavBuffer], { type: 'audio/wav' }),
          },
        };
      } finally {
        this.inFlight = false;
      }
    }

    const channels = decoded.pcmChannels.map((ch) => ch.buffer as ArrayBuffer);
    const request: WorkerRequest = {
      kind: 'assemble',
      channels,
      sampleRateHz: decoded.sampleRateHz,
      channelCount: decoded.channelCount,
      durationSeconds: decoded.durationSeconds,
      segments,
      sanitizedBaseName: source.sanitizedBaseName,
      gapSilenceSeconds,
      fadeDurationMs,
    };

    const response = await this.executeInWorker(decoded, request, channels);
    if (!response.ok) {
      return { ok: false, error: response.error };
    }
    if (response.kind !== 'assemble') {
      return {
        ok: false,
        error: {
          code: 'PROCESSING_FAILED',
          message: '音声処理ワーカーから不正な応答を受信しました。',
        },
      };
    }

    return {
      ok: true,
      value: {
        trackId: createTrackId(),
        downloadFileName: response.downloadFileName,
        durationSeconds: response.durationSeconds,
        segmentCount: response.segmentCount,
        wavByteLength: response.wavBuffer.byteLength,
        wavBlob: new Blob([response.wavBuffer], { type: 'audio/wav' }),
      },
    };
  }

  dispose(): void {
    this.terminateWorker();
  }

  private getOrCreateWorker(): WorkerLike {
    if (this.worker === null) {
      if (this.workerFactory === null) {
        throw new Error('Worker factory is not available.');
      }
      this.worker = this.workerFactory();
    }
    return this.worker;
  }

  private terminateWorker(): void {
    if (this.worker !== null) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.onmessageerror = null;
      this.worker.terminate();
      this.worker = null;
    }
  }

  private executeInWorker(
    decoded: DecodedAudio,
    request: WorkerRequest,
    transferBuffers: ArrayBuffer[]
  ): Promise<WorkerResponse> {
    this.inFlight = true;

    return new Promise<WorkerResponse>((resolve) => {
      let settled = false;
      let activeWorker: WorkerLike;

      const finish = (response: WorkerResponse, shouldTerminate: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;

        if (shouldTerminate) {
          this.terminateWorker();
        } else if (this.worker !== null) {
          this.worker.onmessage = null;
          this.worker.onerror = null;
          this.worker.onmessageerror = null;
        }

        this.inFlight = false;
        resolve(response);
      };

      try {
        activeWorker = this.getOrCreateWorker();
      } catch (cause) {
        finish(
          {
            ok: false,
            error: {
              code: 'PROCESSING_FAILED',
              message: '音声処理ワーカーを起動できませんでした。',
              cause,
            },
            channels: [],
          },
          true
        );
        return;
      }

      activeWorker.onmessage = (event: MessageEvent<WorkerResponse>): void => {
        const response = event.data;
        if (response && Array.isArray(response.channels)) {
          rebindChannels(decoded, response.channels);
        }
        finish(response, false);
      };

      activeWorker.onerror = (event: ErrorEvent | Event): void => {
        finish(
          {
            ok: false,
            error: {
              code: 'PROCESSING_FAILED',
              message:
                '音声処理ワーカーでエラーが発生しました。ファイルを再選択してお試しください。',
              cause: event,
            },
            channels: [],
          },
          true
        );
      };

      activeWorker.onmessageerror = (event: MessageEvent | Event): void => {
        finish(
          {
            ok: false,
            error: {
              code: 'PROCESSING_FAILED',
              message:
                '音声処理ワーカーとのデータ受け渡しに失敗しました。ファイルを再選択してお試しください。',
              cause: event,
            },
            channels: [],
          },
          true
        );
      };

      try {
        activeWorker.postMessage(request, transferBuffers);
      } catch (cause) {
        finish(
          {
            ok: false,
            error: {
              code: 'PROCESSING_FAILED',
              message: '音声処理ワーカーへのデータ送信に失敗しました。',
              cause,
            },
            channels: [],
          },
          true
        );
      }
    });
  }
}

let sharedBridge: AudioWorkerBridge | null = null;

export function getSharedAudioWorkerBridge(): AudioWorkerBridge {
  if (sharedBridge === null) {
    sharedBridge = new AudioWorkerBridge();
  }
  return sharedBridge;
}
