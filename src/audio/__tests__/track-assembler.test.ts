import { describe, expect, it } from 'vitest';
import { createShotDetector } from '../shot-detector';
import { assembleTrackCore } from '../track-assembly-core';
import { createTrackAssembler } from '../track-assembler';
import {
  DEFAULT_THRESHOLD_LEVEL,
  FALLBACK_BASENAME,
  type DecodedAudio,
  type ShotSegment,
  type SourceAudio,
} from '../../types/audio';

function readBlobArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

function readAscii(view: DataView, offset: number, length: number): string {
  let result = '';
  for (let i = 0; i < length; i += 1) {
    result += String.fromCharCode(view.getUint8(offset + i));
  }
  return result;
}

function createSource(
  originalFileName = 'range.m4a',
  sanitizedBaseName = FALLBACK_BASENAME
): SourceAudio {
  return {
    sourceAudioId: 'src-1',
    originalFileName,
    sanitizedBaseName,
    fileSizeBytes: 1024,
    mimeType: 'audio/mp4',
  };
}

function detachBuffer(buffer: ArrayBuffer): void {
  if (typeof (buffer as ArrayBuffer & { transfer?: () => ArrayBuffer }).transfer === 'function') {
    (buffer as ArrayBuffer & { transfer: () => ArrayBuffer }).transfer();
    return;
  }
  structuredClone(buffer, { transfer: [buffer] });
}

describe('TrackAssembler & track-assembly-core', () => {
  it('有効な 44 バイト RIFF/WAVE ヘッダと正確なバイト長を生成する', async () => {
    const assembler = createTrackAssembler();
    const sampleRateHz = 8000;
    const pcm = new Float32Array(sampleRateHz * 2).fill(0.5);
    const decoded: DecodedAudio = {
      decodedAudioId: 'dec-1',
      sourceAudioId: 'src-1',
      sampleRateHz,
      channelCount: 1,
      durationSeconds: 2.0,
      pcmChannels: [pcm],
    };
    const segments: ShotSegment[] = [
      {
        segmentId: 'seg-1',
        peakTimestampSeconds: 1.0,
        startSeconds: 0.5,
        endSeconds: 1.5,
        thresholdLevel: 30,
      },
    ];

    const result = await assembler.assembleTrack(decoded, segments, createSource());

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const expectedDataBytes = sampleRateHz * 1 * 2;
    expect(result.value.wavByteLength).toBe(44 + expectedDataBytes);
    expect(result.value.wavBlob.type).toBe('audio/wav');
    expect(result.value.wavBlob.size).toBe(44 + expectedDataBytes);

    const view = new DataView(await readBlobArrayBuffer(result.value.wavBlob));
    expect(readAscii(view, 0, 4)).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + expectedDataBytes);
    expect(readAscii(view, 8, 4)).toBe('WAVE');
    expect(readAscii(view, 12, 4)).toBe('fmt ');
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(sampleRateHz);
    expect(view.getUint16(34, true)).toBe(16);
    expect(readAscii(view, 36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(expectedDataBytes);
  });

  it('モノラルおよびステレオ音声から正確な 16-bit PCM WAV を生成する', () => {
    const sampleRateHz = 1000;
    const monoPcm = new Float32Array(sampleRateHz).fill(0.5);
    const monoRes = assembleTrackCore({
      pcmChannels: [monoPcm],
      sampleRateHz,
      channelCount: 1,
      durationSeconds: 1.0,
      segments: [
        {
          segmentId: 'seg-1',
          peakTimestampSeconds: 0.5,
          startSeconds: 0.0,
          endSeconds: 1.0,
          thresholdLevel: 30,
        },
      ],
      sanitizedBaseName: 'mono-session',
    });

    expect(monoRes.ok).toBe(true);
    if (monoRes.ok) {
      expect(monoRes.value.durationSeconds).toBeCloseTo(1.0, 5);
      expect(monoRes.value.segmentCount).toBe(1);
      const view = new DataView(monoRes.value.wavBuffer);
      expect(view.getUint16(22, true)).toBe(1);
      // Sample 500 is well outside the 10ms (10 sample) fade edges
      expect(view.getInt16(44 + 500 * 2, true)).toBe(Math.round(0.5 * 0x7fff));
    }

    const left = new Float32Array(sampleRateHz).fill(0.5);
    const right = new Float32Array(sampleRateHz).fill(-0.25);
    const stereoRes = assembleTrackCore({
      pcmChannels: [left, right],
      sampleRateHz,
      channelCount: 2,
      durationSeconds: 1.0,
      segments: [
        {
          segmentId: 'seg-1',
          peakTimestampSeconds: 0.5,
          startSeconds: 0.0,
          endSeconds: 0.5,
          thresholdLevel: 30,
        },
      ],
      sanitizedBaseName: 'stereo-session',
    });

    expect(stereoRes.ok).toBe(true);
    if (stereoRes.ok) {
      expect(stereoRes.value.wavByteLength).toBe(44 + 500 * 2 * 2);
      const view = new DataView(stereoRes.value.wavBuffer);
      expect(view.getUint16(22, true)).toBe(2);
      // Frame 250 (L/R interleaved) is well outside fade edges
      expect(view.getInt16(44 + 250 * 4, true)).toBe(Math.round(0.5 * 0x7fff));
      expect(view.getInt16(44 + 250 * 4 + 2, true)).toBe(Math.round(-0.25 * 0x8000));
    }
  });

  it('重複・隣接区間を 1 本へマージしマージ後の連続区間数を segmentCount とする', () => {
    const sampleRateHz = 1000;
    const pcm = new Float32Array(sampleRateHz * 10).fill(0.5);
    // Unsorted segments: [1.0, 3.0], [2.5, 4.0] (overlap), [4.0, 5.0] (adjacent) -> merged [1.0, 5.0]
    // Plus separate segment [7.0, 8.0] -> total 2 merged segments, 4.0s + 0.3s + 1.0s = 5.3s
    const res = assembleTrackCore({
      pcmChannels: [pcm],
      sampleRateHz,
      channelCount: 1,
      durationSeconds: 10.0,
      segments: [
        {
          segmentId: 'seg-3',
          peakTimestampSeconds: 7.5,
          startSeconds: 7.0,
          endSeconds: 8.0,
          thresholdLevel: 30,
        },
        {
          segmentId: 'seg-2',
          peakTimestampSeconds: 3.0,
          startSeconds: 2.5,
          endSeconds: 4.0,
          thresholdLevel: 30,
        },
        {
          segmentId: 'seg-1',
          peakTimestampSeconds: 2.0,
          startSeconds: 1.0,
          endSeconds: 3.0,
          thresholdLevel: 30,
        },
        {
          segmentId: 'seg-4',
          peakTimestampSeconds: 4.5,
          startSeconds: 4.0,
          endSeconds: 5.0,
          thresholdLevel: 30,
        },
      ],
      sanitizedBaseName: 'merged-test',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.segmentCount).toBe(2);
    expect(res.value.durationSeconds).toBeCloseTo(5.3, 5);
  });

  it('分離区間間に 0.3s 無音を挿入し fadeDurationMs を [5, 15] ms にクランプして線形フェードする', () => {
    const sampleRateHz = 1000;
    const pcm = new Float32Array(sampleRateHz * 5).fill(0.8);
    const segments: ShotSegment[] = [
      {
        segmentId: 'seg-1',
        peakTimestampSeconds: 0.5,
        startSeconds: 0.0,
        endSeconds: 1.0,
        thresholdLevel: 30,
      },
      {
        segmentId: 'seg-2',
        peakTimestampSeconds: 3.5,
        startSeconds: 3.0,
        endSeconds: 4.0,
        thresholdLevel: 30,
      },
    ];

    // fadeDurationMs: 0 is clamped to 5ms (= 5 samples at 1000 Hz)
    const clampedLow = assembleTrackCore({
      pcmChannels: [pcm],
      sampleRateHz,
      channelCount: 1,
      durationSeconds: 5.0,
      segments,
      sanitizedBaseName: 'fade-low',
      fadeDurationMs: 0,
    });
    expect(clampedLow.ok).toBe(true);
    if (clampedLow.ok) {
      expect(clampedLow.value.durationSeconds).toBeCloseTo(2.3, 5);
      expect(clampedLow.value.segmentCount).toBe(2);
      const view = new DataView(clampedLow.value.wavBuffer);
      // Sample 0 is 0 (fade-in start), sample 5 is full amplitude (5ms fade complete)
      expect(view.getInt16(44, true)).toBe(0);
      expect(view.getInt16(44 + 5 * 2, true)).toBe(Math.round(0.8 * 0x7fff));
      // Sample 999 is 0 (fade-out end)
      expect(view.getInt16(44 + 999 * 2, true)).toBe(0);
      // Gap silence samples [1000..1299] are 0
      expect(view.getInt16(44 + 1000 * 2, true)).toBe(0);
      expect(view.getInt16(44 + 1299 * 2, true)).toBe(0);
    }

    // fadeDurationMs: 50 is clamped to 15ms (= 15 samples at 1000 Hz)
    const clampedHigh = assembleTrackCore({
      pcmChannels: [pcm],
      sampleRateHz,
      channelCount: 1,
      durationSeconds: 5.0,
      segments: [segments[0]],
      sanitizedBaseName: 'fade-high',
      fadeDurationMs: 50,
    });
    expect(clampedHigh.ok).toBe(true);
    if (clampedHigh.ok) {
      const view = new DataView(clampedHigh.value.wavBuffer);
      // Sample 14 is still fading (< full), sample 15 is full amplitude
      expect(view.getInt16(44 + 14 * 2, true)).toBeLessThan(Math.round(0.8 * 0x7fff));
      expect(view.getInt16(44 + 15 * 2, true)).toBe(Math.round(0.8 * 0x7fff));
    }

    // Extremely short segment (6 samples) safely clamps fadeSamples to floor(6 / 2) = 3
    const ultraShort = assembleTrackCore({
      pcmChannels: [new Float32Array(20).fill(0.5)],
      sampleRateHz: 1000,
      channelCount: 1,
      durationSeconds: 0.02,
      segments: [
        {
          segmentId: 'seg-short',
          peakTimestampSeconds: 0.003,
          startSeconds: 0.0,
          endSeconds: 0.006,
          thresholdLevel: 30,
        },
      ],
      sanitizedBaseName: 'ultra-short',
      fadeDurationMs: 15,
    });
    expect(ultraShort.ok).toBe(true);
    if (ultraShort.ok) {
      expect(ultraShort.value.wavByteLength).toBe(44 + 6 * 2);
    }
  });

  it('source.sanitizedBaseName を再サニタイズせずそのまま <sanitizedBaseName>_shots.wav を生成する', () => {
    const res = assembleTrackCore({
      pcmChannels: [new Float32Array(1000).fill(0.5)],
      sampleRateHz: 1000,
      channelCount: 1,
      durationSeconds: 1.0,
      segments: [
        {
          segmentId: 'seg-1',
          peakTimestampSeconds: 0.5,
          startSeconds: 0.0,
          endSeconds: 1.0,
          thresholdLevel: 30,
        },
      ],
      // Contains a dot (from multi-dot original name) -> must NOT strip extension a second time
      sanitizedBaseName: 'session.2026.12.05',
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.downloadFileName).toBe('session.2026.12.05_shots.wav');
    }
  });

  it('全異常系（空区間・detach・不正メタデータ・チャンネル長不一致・有効範囲 0 件）を PROCESSING_FAILED へ収束させる', () => {
    const validSeg: ShotSegment = {
      segmentId: 'seg-1',
      peakTimestampSeconds: 0.5,
      startSeconds: 0.0,
      endSeconds: 1.0,
      thresholdLevel: 30,
    };

    // Empty segments
    const emptySeg = assembleTrackCore({
      pcmChannels: [new Float32Array(100)],
      sampleRateHz: 1000,
      channelCount: 1,
      durationSeconds: 0.1,
      segments: [],
      sanitizedBaseName: 'test',
    });
    expect(emptySeg.ok).toBe(false);
    if (!emptySeg.ok) expect(emptySeg.error.code).toBe('PROCESSING_FAILED');

    // Detached buffer
    const detached = new Float32Array(100);
    detachBuffer(detached.buffer);
    const detachedRes = assembleTrackCore({
      pcmChannels: [detached],
      sampleRateHz: 1000,
      channelCount: 1,
      durationSeconds: 0.1,
      segments: [validSeg],
      sanitizedBaseName: 'test',
    });
    expect(detachedRes.ok).toBe(false);
    if (!detachedRes.ok) expect(detachedRes.error.code).toBe('PROCESSING_FAILED');

    // Mismatched channel lengths
    const mismatchRes = assembleTrackCore({
      pcmChannels: [new Float32Array(100), new Float32Array(50)],
      sampleRateHz: 1000,
      channelCount: 2,
      durationSeconds: 0.1,
      segments: [validSeg],
      sanitizedBaseName: 'test',
    });
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) expect(mismatchRes.error.code).toBe('PROCESSING_FAILED');

    // Zero-length valid range (start === end)
    const zeroRangeRes = assembleTrackCore({
      pcmChannels: [new Float32Array(100)],
      sampleRateHz: 1000,
      channelCount: 1,
      durationSeconds: 0.1,
      segments: [{ ...validSeg, startSeconds: 0.05, endSeconds: 0.05 }],
      sanitizedBaseName: 'test',
    });
    expect(zeroRangeRes.ok).toBe(false);
    if (!zeroRangeRes.ok) expect(zeroRangeRes.error.code).toBe('PROCESSING_FAILED');
  });

  it('10 秒合成音声での検出＋結合合計が 2 秒以内に完了する', async () => {
    const assembler = createTrackAssembler();
    const detector = createShotDetector();
    const sampleRateHz = 44100;
    const totalSamples = sampleRateHz * 10;
    const left = new Float32Array(totalSamples);
    const right = new Float32Array(totalSamples);

    for (const peakSec of [2.0, 6.0]) {
      const start = Math.round((peakSec - 0.01) * sampleRateHz);
      const end = Math.round((peakSec + 0.01) * sampleRateHz);
      for (let i = start; i < end; i += 1) {
        left[i] = 0.6;
        right[i] = 0.6;
      }
    }

    const decoded: DecodedAudio = {
      decodedAudioId: 'dec-perf',
      sourceAudioId: 'src-1',
      sampleRateHz,
      channelCount: 2,
      durationSeconds: 10.0,
      pcmChannels: [left, right],
    };

    const startedAt = performance.now();
    const detected = await detector.detectShots(decoded, DEFAULT_THRESHOLD_LEVEL);
    expect(detected.ok).toBe(true);
    if (!detected.ok) return;

    const assembled = await assembler.assembleTrack(decoded, detected.value, createSource());
    const elapsedMs = performance.now() - startedAt;

    expect(assembled.ok).toBe(true);
    if (assembled.ok) {
      expect(assembled.value.segmentCount).toBe(2);
      expect(assembled.value.wavByteLength).toBeGreaterThan(44);
    }
    expect(elapsedMs).toBeLessThan(2000);
  });
});
