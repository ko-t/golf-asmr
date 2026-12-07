import { describe, expect, it, vi } from 'vitest';
import { AudioWorkerBridge } from '../audio-worker-bridge';
import { detectShotsCore } from '../shot-detection-core';
import { assembleTrackCore } from '../track-assembly-core';
import { createShotDetector } from '../shot-detector';
import { createTrackAssembler } from '../track-assembler';
import type { WorkerLike, WorkerRequest, WorkerResponse } from '../worker-protocol';
import {
  DEFAULT_THRESHOLD_LEVEL,
  type DecodedAudio,
  type ShotSegment,
  type SourceAudio,
} from '../../types/audio';

function createDecodedAudio(sampleRateHz = 1000, durationSeconds = 4.0): DecodedAudio {
  const totalSamples = Math.round(sampleRateHz * durationSeconds);
  const left = new Float32Array(totalSamples);
  const right = new Float32Array(totalSamples);
  const pulseStart = Math.round(1.5 * sampleRateHz);
  const pulseEnd = Math.round(1.52 * sampleRateHz);
  for (let i = pulseStart; i < pulseEnd; i += 1) {
    left[i] = 0.6;
    right[i] = 0.6;
  }
  return {
    decodedAudioId: 'dec-bridge',
    sourceAudioId: 'src-bridge',
    sampleRateHz,
    channelCount: 2,
    durationSeconds,
    pcmChannels: [left, right],
  };
}

function createSourceAudio(sanitizedBaseName = 'range-session'): SourceAudio {
  return {
    sourceAudioId: 'src-bridge',
    originalFileName: `${sanitizedBaseName}.m4a`,
    sanitizedBaseName,
    fileSizeBytes: 2048,
    mimeType: 'audio/mp4',
  };
}

function isDetached(buffer: ArrayBufferLike): boolean {
  return (buffer as ArrayBuffer & { detached?: boolean }).detached === true;
}

class MockWorker implements WorkerLike {
  onmessage: ((event: MessageEvent<WorkerResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent | Event) => void) | null = null;
  onmessageerror: ((event: MessageEvent | Event) => void) | null = null;

  readonly postMessageCalls: Array<{ message: WorkerRequest; transfer: Transferable[] }> = [];
  readonly terminate = vi.fn();
  private readonly handler: (
    worker: MockWorker,
    transferredReq: WorkerRequest,
    rawTransfer: Transferable[]
  ) => void;

  constructor(
    handler: (
      worker: MockWorker,
      transferredReq: WorkerRequest,
      rawTransfer: Transferable[]
    ) => void
  ) {
    this.handler = handler;
  }

  postMessage(message: WorkerRequest, transfer: Transferable[]): void {
    this.postMessageCalls.push({ message, transfer: [...transfer] });
    // Simulate real Transferable ownership move (detaches caller buffers)
    const transferredReq = structuredClone(message, { transfer });
    this.handler(this, transferredReq, transfer);
  }

  respond(response: WorkerResponse, transfer: Transferable[]): void {
    const cloned = structuredClone(response, { transfer });
    this.onmessage?.({ data: cloned } as MessageEvent<WorkerResponse>);
  }

  triggerError(): void {
    this.onerror?.(new Event('error'));
  }

  triggerMessageError(): void {
    this.onmessageerror?.(new MessageEvent('messageerror'));
  }
}

function createRealBehaviorMockWorker(): MockWorker {
  return new MockWorker((worker, req) => {
    queueMicrotask(() => {
      const pcmChannels = req.channels.map((buf) => new Float32Array(buf));
      if (req.kind === 'detect') {
        const res = detectShotsCore({
          pcmChannels,
          sampleRateHz: req.sampleRateHz,
          channelCount: req.channelCount,
          durationSeconds: req.durationSeconds,
          thresholdLevel: req.thresholdLevel,
          preShotSeconds: req.preShotSeconds,
          postShotSeconds: req.postShotSeconds,
        });
        if (res.ok) {
          worker.respond(
            { ok: true, kind: 'detect', segments: res.value, channels: req.channels },
            req.channels
          );
        } else {
          worker.respond({ ok: false, error: res.error, channels: req.channels }, req.channels);
        }
        return;
      }

      const res = assembleTrackCore({
        pcmChannels,
        sampleRateHz: req.sampleRateHz,
        channelCount: req.channelCount,
        durationSeconds: req.durationSeconds,
        segments: req.segments,
        sanitizedBaseName: req.sanitizedBaseName,
        gapSilenceSeconds: req.gapSilenceSeconds,
        fadeDurationMs: req.fadeDurationMs,
      });
      if (res.ok) {
        worker.respond(
          {
            ok: true,
            kind: 'assemble',
            wavBuffer: res.value.wavBuffer,
            downloadFileName: res.value.downloadFileName,
            durationSeconds: res.value.durationSeconds,
            segmentCount: res.value.segmentCount,
            channels: req.channels,
          },
          [res.value.wavBuffer, ...req.channels]
        );
      } else {
        worker.respond({ ok: false, error: res.error, channels: req.channels }, req.channels);
      }
    });
  });
}

describe('AudioWorkerBridge', () => {
  it('detect と assemble で Transferable 往復送信・再バインドし、単一 Worker を遅延生成・再利用する', async () => {
    const workers: MockWorker[] = [];
    const factory = vi.fn(() => {
      const w = createRealBehaviorMockWorker();
      workers.push(w);
      return w;
    });

    const bridge = new AudioWorkerBridge(factory);
    const detector = createShotDetector(bridge);
    const assembler = createTrackAssembler(bridge);

    // Lazy creation: no worker created before first request
    expect(factory).toHaveBeenCalledTimes(0);

    const decoded = createDecodedAudio();
    const source = createSourceAudio('my-driving-range');

    const detected = await detector.detectShots(decoded, DEFAULT_THRESHOLD_LEVEL);
    expect(detected.ok).toBe(true);
    if (!detected.ok) return;
    expect(detected.value).toHaveLength(1);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(workers[0].postMessageCalls).toHaveLength(1);
    expect(workers[0].postMessageCalls[0].transfer).toHaveLength(2);
    // Channels are rebound and non-detached after round-trip
    expect(decoded.pcmChannels.every((ch) => !isDetached(ch.buffer) && ch.byteLength > 0)).toBe(
      true
    );

    const assembled = await assembler.assembleTrack(decoded, detected.value, source);
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.value.downloadFileName).toBe('my-driving-range_shots.wav');
    expect(assembled.value.segmentCount).toBe(1);
    expect(assembled.value.wavBlob.type).toBe('audio/wav');
    expect(assembled.value.wavByteLength).toBeGreaterThan(44);
    // Reused the exact same single worker
    expect(factory).toHaveBeenCalledTimes(1);
    expect(workers[0].postMessageCalls).toHaveLength(2);
    expect(decoded.pcmChannels.every((ch) => !isDetached(ch.buffer) && ch.byteLength > 0)).toBe(
      true
    );

    bridge.dispose();
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
  });

  it('Worker 側が業務エラーを返した場合でも channels を返却・再バインドして非 detach 状態を維持する', async () => {
    const mockWorker = new MockWorker((worker, req) => {
      queueMicrotask(() => {
        worker.respond(
          {
            ok: false,
            error: { code: 'PROCESSING_FAILED', message: 'simulated business error' },
            channels: req.channels,
          },
          req.channels
        );
      });
    });

    const bridge = new AudioWorkerBridge(() => mockWorker);
    const decoded = createDecodedAudio();

    const result = await bridge.detectShots(decoded, DEFAULT_THRESHOLD_LEVEL);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('PROCESSING_FAILED');
    }
    expect(decoded.pcmChannels.every((ch) => !isDetached(ch.buffer) && ch.byteLength > 0)).toBe(
      true
    );
  });

  it('inFlight 中の並列再入リクエストは Transferable 移譲せず即座に PROCESSING_FAILED で拒否し、完了後に正常復帰する', async () => {
    const pendingReleases: Array<() => void> = [];
    const mockWorker = new MockWorker((worker, req) => {
      pendingReleases.push(() => {
        if (req.kind !== 'detect') {
          return;
        }
        const pcmChannels = req.channels.map((buf) => new Float32Array(buf));
        const res = detectShotsCore({
          pcmChannels,
          sampleRateHz: req.sampleRateHz,
          channelCount: req.channelCount,
          durationSeconds: req.durationSeconds,
          thresholdLevel: req.thresholdLevel,
          preShotSeconds: req.preShotSeconds,
          postShotSeconds: req.postShotSeconds,
        });
        if (res.ok) {
          worker.respond(
            { ok: true, kind: 'detect', segments: res.value, channels: req.channels },
            req.channels
          );
        }
      });
    });

    const bridge = new AudioWorkerBridge(() => mockWorker);
    const decoded1 = createDecodedAudio();
    const decoded2 = createDecodedAudio();

    const firstPromise = bridge.detectShots(decoded1, DEFAULT_THRESHOLD_LEVEL);
    // Concurrent second request while first is still in flight
    const concurrentResult = await bridge.detectShots(decoded2, DEFAULT_THRESHOLD_LEVEL);

    expect(concurrentResult.ok).toBe(false);
    if (!concurrentResult.ok) {
      expect(concurrentResult.error.code).toBe('PROCESSING_FAILED');
    }
    // Second request must NOT have transferred buffers or called postMessage
    expect(mockWorker.postMessageCalls).toHaveLength(1);
    expect(decoded2.pcmChannels.every((ch) => !isDetached(ch.buffer) && ch.byteLength > 0)).toBe(
      true
    );

    // Complete first request
    pendingReleases.shift()?.();
    const firstResult = await firstPromise;
    expect(firstResult.ok).toBe(true);

    // Next request after completion succeeds normally
    const thirdPromise = bridge.detectShots(decoded2, DEFAULT_THRESHOLD_LEVEL);
    pendingReleases.shift()?.();
    const thirdResult = await thirdPromise;
    expect(thirdResult.ok).toBe(true);
    expect(mockWorker.postMessageCalls).toHaveLength(2);
  });

  it('onerror / messageerror 発生時に terminate して PROCESSING_FAILED を返し、次回リクエストで新 Worker を生成する', async () => {
    const createdWorkers: MockWorker[] = [];
    let mode: 'onerror' | 'messageerror' | 'ok' = 'onerror';

    const factory = vi.fn(() => {
      const w = new MockWorker((worker, req) => {
        queueMicrotask(() => {
          if (mode === 'onerror') {
            worker.triggerError();
            return;
          }
          if (mode === 'messageerror') {
            worker.triggerMessageError();
            return;
          }
          if (req.kind !== 'detect') {
            return;
          }
          const pcmChannels = req.channels.map((buf) => new Float32Array(buf));
          const res = detectShotsCore({
            pcmChannels,
            sampleRateHz: req.sampleRateHz,
            channelCount: req.channelCount,
            durationSeconds: req.durationSeconds,
            thresholdLevel: req.thresholdLevel,
            preShotSeconds: req.preShotSeconds,
            postShotSeconds: req.postShotSeconds,
          });
          if (res.ok) {
            worker.respond(
              { ok: true, kind: 'detect', segments: res.value, channels: req.channels },
              req.channels
            );
          }
        });
      });
      createdWorkers.push(w);
      return w;
    });

    const bridge = new AudioWorkerBridge(factory);

    // 1. onerror terminates worker #1 and returns PROCESSING_FAILED
    const errRes1 = await bridge.detectShots(createDecodedAudio(), DEFAULT_THRESHOLD_LEVEL);
    expect(errRes1.ok).toBe(false);
    if (!errRes1.ok) expect(errRes1.error.code).toBe('PROCESSING_FAILED');
    expect(createdWorkers).toHaveLength(1);
    expect(createdWorkers[0].terminate).toHaveBeenCalledTimes(1);

    // 2. messageerror spawns worker #2, terminates it, and returns PROCESSING_FAILED
    mode = 'messageerror';
    const errRes2 = await bridge.detectShots(createDecodedAudio(), DEFAULT_THRESHOLD_LEVEL);
    expect(errRes2.ok).toBe(false);
    if (!errRes2.ok) expect(errRes2.error.code).toBe('PROCESSING_FAILED');
    expect(createdWorkers).toHaveLength(2);
    expect(createdWorkers[1].terminate).toHaveBeenCalledTimes(1);

    // 3. Recovery spawns clean worker #3 and succeeds
    mode = 'ok';
    const okRes = await bridge.detectShots(createDecodedAudio(), DEFAULT_THRESHOLD_LEVEL);
    expect(okRes.ok).toBe(true);
    expect(createdWorkers).toHaveLength(3);
    expect(createdWorkers[2].terminate).toHaveBeenCalledTimes(0);
  });

  it('Worker 未定義環境では純粋計算コアへ非同期フォールバックし同一結果を返す', async () => {
    const fallbackBridge = new AudioWorkerBridge(null);
    const decoded = createDecodedAudio();
    const source = createSourceAudio('fallback-test');

    const detected = await fallbackBridge.detectShots(decoded, DEFAULT_THRESHOLD_LEVEL);
    const pureDetected = detectShotsCore({
      pcmChannels: decoded.pcmChannels,
      sampleRateHz: decoded.sampleRateHz,
      channelCount: decoded.channelCount,
      durationSeconds: decoded.durationSeconds,
      thresholdLevel: DEFAULT_THRESHOLD_LEVEL,
    });

    expect(detected).toEqual(pureDetected);
    expect(detected.ok).toBe(true);
    if (!detected.ok) return;

    const segments: ShotSegment[] = detected.value;
    const assembled = await fallbackBridge.assembleTrack(decoded, segments, source);
    expect(assembled.ok).toBe(true);
    if (assembled.ok) {
      expect(assembled.value.downloadFileName).toBe('fallback-test_shots.wav');
      expect(assembled.value.segmentCount).toBe(1);
      expect(assembled.value.wavByteLength).toBeGreaterThan(44);
    }
  });
});
