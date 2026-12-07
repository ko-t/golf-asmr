import { describe, expect, it } from 'vitest';
import {
  calculateRmsThreshold,
  clampThresholdLevel,
  detectShotsCore,
} from '../shot-detection-core';
import { createShotDetector } from '../shot-detector';
import { DEFAULT_THRESHOLD_LEVEL, type DecodedAudio } from '../../types/audio';

function createSyntheticAudio(
  durationSeconds: number,
  sampleRateHz: number,
  pulses: Array<{ centerSeconds: number; durationSeconds?: number; amplitude: number }>,
  channelCount = 1
): DecodedAudio {
  const totalSamples = Math.round(durationSeconds * sampleRateHz);
  const channels = Array.from({ length: channelCount }, () => new Float32Array(totalSamples));

  for (const pulse of pulses) {
    const pulseDur = pulse.durationSeconds ?? 0.02;
    const startSample = Math.max(
      0,
      Math.round((pulse.centerSeconds - pulseDur / 2) * sampleRateHz)
    );
    const endSample = Math.min(
      totalSamples,
      Math.round((pulse.centerSeconds + pulseDur / 2) * sampleRateHz)
    );
    for (let ch = 0; ch < channelCount; ch += 1) {
      for (let i = startSample; i < endSample; i += 1) {
        channels[ch][i] = pulse.amplitude;
      }
    }
  }

  return {
    decodedAudioId: 'dec-test',
    sourceAudioId: 'src-test',
    sampleRateHz,
    channelCount,
    durationSeconds,
    pcmChannels: channels,
  };
}

function detachBuffer(buffer: ArrayBuffer): void {
  if (typeof (buffer as ArrayBuffer & { transfer?: () => ArrayBuffer }).transfer === 'function') {
    (buffer as ArrayBuffer & { transfer: () => ArrayBuffer }).transfer();
    return;
  }
  structuredClone(buffer, { transfer: [buffer] });
}

describe('ShotDetector & shot-detection-core', () => {
  it('単発ショットを検出し前後 1.0s / 2.0s で切り出す', async () => {
    const detector = createShotDetector();
    const audio = createSyntheticAudio(6.0, 44100, [{ centerSeconds: 2.5, amplitude: 0.5 }]);

    const result = await detector.detectShots(audio, DEFAULT_THRESHOLD_LEVEL);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toHaveLength(1);
    const seg = result.value[0];
    expect(seg.peakTimestampSeconds).toBeCloseTo(2.5, 2);
    expect(seg.startSeconds).toBeCloseTo(seg.peakTimestampSeconds - 1.0, 6);
    expect(seg.endSeconds).toBeCloseTo(seg.peakTimestampSeconds + 2.0, 6);
    expect(seg.thresholdLevel).toBe(DEFAULT_THRESHOLD_LEVEL);
  });

  it('1.5s クールダウン境界で 1.49s 間隔は抑止しちょうど 1.50s 間隔は採用する（抑止候補は起算点非更新）', () => {
    // 10ms hop (0.01s), 20ms window -> frame centers at 0.01, 0.02, ...
    // 2.01s and 3.50s -> difference = 1.49s (< 1.5s -> suppressed)
    // Third pulse at 3.60s -> 3.60 - 2.01 = 1.59s (>= 1.5s from first adopted peak -> accepted,
    // proving suppressed candidate at 3.50s did not reset the cooldown origin)
    const suppressedAudio = createSyntheticAudio(8.0, 44100, [
      { centerSeconds: 2.01, durationSeconds: 0.02, amplitude: 0.6 },
      { centerSeconds: 3.5, durationSeconds: 0.02, amplitude: 0.6 },
      { centerSeconds: 3.6, durationSeconds: 0.02, amplitude: 0.6 },
    ]);
    const suppressedResult = detectShotsCore({
      pcmChannels: suppressedAudio.pcmChannels,
      sampleRateHz: suppressedAudio.sampleRateHz,
      channelCount: suppressedAudio.channelCount,
      durationSeconds: suppressedAudio.durationSeconds,
      thresholdLevel: DEFAULT_THRESHOLD_LEVEL,
    });
    expect(suppressedResult.ok).toBe(true);
    if (suppressedResult.ok) {
      expect(suppressedResult.value).toHaveLength(2);
      expect(suppressedResult.value[0].peakTimestampSeconds).toBeCloseTo(2.01, 6);
      expect(suppressedResult.value[1].peakTimestampSeconds).toBeCloseTo(3.6, 6);
    }

    // 2.01s and 3.51s -> difference = exactly 1.50s (>= 1.5s -> accepted)
    const acceptedAudio = createSyntheticAudio(8.0, 44100, [
      { centerSeconds: 2.01, durationSeconds: 0.02, amplitude: 0.6 },
      { centerSeconds: 3.51, durationSeconds: 0.02, amplitude: 0.6 },
    ]);
    const acceptedResult = detectShotsCore({
      pcmChannels: acceptedAudio.pcmChannels,
      sampleRateHz: acceptedAudio.sampleRateHz,
      channelCount: acceptedAudio.channelCount,
      durationSeconds: acceptedAudio.durationSeconds,
      thresholdLevel: DEFAULT_THRESHOLD_LEVEL,
    });
    expect(acceptedResult.ok).toBe(true);
    if (acceptedResult.ok) {
      expect(acceptedResult.value).toHaveLength(2);
      expect(
        acceptedResult.value[1].peakTimestampSeconds - acceptedResult.value[0].peakTimestampSeconds
      ).toBeCloseTo(1.5, 6);
    }
  });

  it('先頭 0.5s・末尾 duration - 0.5s・3s 未満短音声の切り出し区間を [0.0, durationSeconds] へクランプする', () => {
    const audio = createSyntheticAudio(4.0, 44100, [
      { centerSeconds: 0.5, amplitude: 0.5 },
      { centerSeconds: 3.5, amplitude: 0.5 },
    ]);

    const result = detectShotsCore({
      pcmChannels: audio.pcmChannels,
      sampleRateHz: audio.sampleRateHz,
      channelCount: audio.channelCount,
      durationSeconds: audio.durationSeconds,
      thresholdLevel: DEFAULT_THRESHOLD_LEVEL,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toHaveLength(2);
      expect(result.value[0].startSeconds).toBe(0.0);
      expect(result.value[1].endSeconds).toBe(4.0);
    }

    const shortAudio = createSyntheticAudio(2.0, 44100, [{ centerSeconds: 1.0, amplitude: 0.5 }]);
    const shortResult = detectShotsCore({
      pcmChannels: shortAudio.pcmChannels,
      sampleRateHz: shortAudio.sampleRateHz,
      channelCount: shortAudio.channelCount,
      durationSeconds: shortAudio.durationSeconds,
      thresholdLevel: DEFAULT_THRESHOLD_LEVEL,
    });
    expect(shortResult.ok).toBe(true);
    if (shortResult.ok) {
      expect(shortResult.value).toHaveLength(1);
      expect(shortResult.value[0].startSeconds).toBe(0.0);
      expect(shortResult.value[0].endSeconds).toBe(2.0);
    }
  });

  it('末尾端数サンプルを走査除外し、20ms 未満の短音声は全サンプル 1 フレームとして評価する', () => {
    // 1000 Hz: windowSamples = 20, hopSamples = 10. Total 25 samples -> only frame [0..20) is scanned;
    // tail samples [20..25) with high amplitude are excluded.
    const withTail = new Float32Array(25);
    for (let i = 20; i < 25; i += 1) {
      withTail[i] = 0.9;
    }
    const tailResult = detectShotsCore({
      pcmChannels: [withTail],
      sampleRateHz: 1000,
      channelCount: 1,
      durationSeconds: 0.025,
      thresholdLevel: 30,
    });
    expect(tailResult.ok).toBe(true);
    if (tailResult.ok) {
      expect(tailResult.value).toEqual([]);
    }

    // Audio shorter than 20ms (10 samples at 1000 Hz = 10ms) -> evaluated as 1 frame
    const subWindow = new Float32Array(10).fill(0.5);
    const subWindowResult = detectShotsCore({
      pcmChannels: [subWindow],
      sampleRateHz: 1000,
      channelCount: 1,
      durationSeconds: 0.01,
      thresholdLevel: 30,
    });
    expect(subWindowResult.ok).toBe(true);
    if (subWindowResult.ok) {
      expect(subWindowResult.value).toHaveLength(1);
      expect(subWindowResult.value[0].peakTimestampSeconds).toBeCloseTo(0.005, 6);
      expect(subWindowResult.value[0].startSeconds).toBe(0);
      expect(subWindowResult.value[0].endSeconds).toBe(0.01);
    }
  });

  it('閾値クランプと対数マッピング式が 1..100 で厳密単調増加し高閾値で小音量パルスを除外する', () => {
    expect(clampThresholdLevel(Number.NaN)).toBe(DEFAULT_THRESHOLD_LEVEL);
    expect(clampThresholdLevel(Number.POSITIVE_INFINITY)).toBe(DEFAULT_THRESHOLD_LEVEL);
    expect(clampThresholdLevel(0)).toBe(1);
    expect(clampThresholdLevel(150)).toBe(100);
    expect(clampThresholdLevel(29.6)).toBe(30);

    expect(calculateRmsThreshold(1)).toBeCloseTo(0.005, 6);
    expect(calculateRmsThreshold(30)).toBeCloseTo(0.005 * Math.pow(100, 29 / 99), 6);
    expect(calculateRmsThreshold(100)).toBeCloseTo(0.5, 6);
    for (let level = 1; level < 100; level += 1) {
      expect(calculateRmsThreshold(level + 1)).toBeGreaterThan(calculateRmsThreshold(level));
    }

    const mediumPulseAudio = createSyntheticAudio(5.0, 44100, [
      { centerSeconds: 2.0, amplitude: 0.05 },
    ]);

    const lowThresholdResult = detectShotsCore({
      pcmChannels: mediumPulseAudio.pcmChannels,
      sampleRateHz: mediumPulseAudio.sampleRateHz,
      channelCount: mediumPulseAudio.channelCount,
      durationSeconds: mediumPulseAudio.durationSeconds,
      thresholdLevel: 10,
    });
    const highThresholdResult = detectShotsCore({
      pcmChannels: mediumPulseAudio.pcmChannels,
      sampleRateHz: mediumPulseAudio.sampleRateHz,
      channelCount: mediumPulseAudio.channelCount,
      durationSeconds: mediumPulseAudio.durationSeconds,
      thresholdLevel: 90,
    });

    expect(lowThresholdResult.ok && lowThresholdResult.value.length === 1).toBe(true);
    expect(highThresholdResult.ok && highThresholdResult.value.length === 0).toBe(true);
  });

  it('閾値以上の音が 0 件のときエラーではなく空配列を返す', () => {
    const silentAudio = createSyntheticAudio(5.0, 44100, []);

    const result = detectShotsCore({
      pcmChannels: silentAudio.pcmChannels,
      sampleRateHz: silentAudio.sampleRateHz,
      channelCount: silentAudio.channelCount,
      durationSeconds: silentAudio.durationSeconds,
      thresholdLevel: DEFAULT_THRESHOLD_LEVEL,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual([]);
    }
  });

  it('BR2.2 / SD-05 優先評価順に従い detach・0秒・チャンネル長不一致・不正メタデータを分類する', () => {
    // 1. Detached channel (even when durationSeconds === 0) -> PROCESSING_FAILED
    const detachedCh = new Float32Array([0.5, 0.5]);
    detachBuffer(detachedCh.buffer);
    const detachedRes = detectShotsCore({
      pcmChannels: [detachedCh],
      sampleRateHz: 44100,
      channelCount: 1,
      durationSeconds: 0,
      thresholdLevel: 30,
    });
    expect(detachedRes.ok).toBe(false);
    if (!detachedRes.ok) {
      expect(detachedRes.error.code).toBe('PROCESSING_FAILED');
    }

    // 2. Non-detached empty channels -> ZERO_DURATION
    const emptyChRes = detectShotsCore({
      pcmChannels: [new Float32Array(0), new Float32Array(0)],
      sampleRateHz: 44100,
      channelCount: 2,
      durationSeconds: 1.0,
      thresholdLevel: 30,
    });
    expect(emptyChRes.ok).toBe(false);
    if (!emptyChRes.ok) {
      expect(emptyChRes.error.code).toBe('ZERO_DURATION');
    }

    // 2b. durationSeconds <= 0 -> ZERO_DURATION
    const zeroDurRes = detectShotsCore({
      pcmChannels: [new Float32Array(100)],
      sampleRateHz: 44100,
      channelCount: 1,
      durationSeconds: 0,
      thresholdLevel: 30,
    });
    expect(zeroDurRes.ok).toBe(false);
    if (!zeroDurRes.ok) {
      expect(zeroDurRes.error.code).toBe('ZERO_DURATION');
    }

    // 3. Mismatched channel lengths -> PROCESSING_FAILED
    const mismatchRes = detectShotsCore({
      pcmChannels: [new Float32Array(100), new Float32Array(50)],
      sampleRateHz: 44100,
      channelCount: 2,
      durationSeconds: 1.0,
      thresholdLevel: 30,
    });
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok) {
      expect(mismatchRes.error.code).toBe('PROCESSING_FAILED');
    }

    // 3b. Invalid sampleRateHz -> PROCESSING_FAILED
    const badRateRes = detectShotsCore({
      pcmChannels: [new Float32Array(100)],
      sampleRateHz: 0,
      channelCount: 1,
      durationSeconds: 1.0,
      thresholdLevel: 30,
    });
    expect(badRateRes.ok).toBe(false);
    if (!badRateRes.ok) {
      expect(badRateRes.error.code).toBe('PROCESSING_FAILED');
    }
  });

  it('ステレオ入力のオンザフライ平均が等価なモノラル入力と同一結果を返す', () => {
    const sampleRateHz = 44100;
    const totalSamples = sampleRateHz * 4;
    const left = new Float32Array(totalSamples);
    const right = new Float32Array(totalSamples);
    const mono = new Float32Array(totalSamples);

    const start = Math.round(1.5 * sampleRateHz);
    const end = Math.round(1.52 * sampleRateHz);
    for (let i = start; i < end; i += 1) {
      left[i] = 0.8;
      right[i] = 0.2;
      mono[i] = (left[i] + right[i]) / 2;
    }

    const stereoResult = detectShotsCore({
      pcmChannels: [left, right],
      sampleRateHz,
      channelCount: 2,
      durationSeconds: 4.0,
      thresholdLevel: DEFAULT_THRESHOLD_LEVEL,
    });
    const monoResult = detectShotsCore({
      pcmChannels: [mono],
      sampleRateHz,
      channelCount: 1,
      durationSeconds: 4.0,
      thresholdLevel: DEFAULT_THRESHOLD_LEVEL,
    });

    expect(stereoResult.ok && monoResult.ok).toBe(true);
    if (stereoResult.ok && monoResult.ok) {
      expect(stereoResult.value).toEqual(monoResult.value);
    }
  });

  it('10 秒合成音声（44.1kHz ステレオ）の検出が 2 秒以内に完了し完全決定論的である', () => {
    const audio = createSyntheticAudio(
      10.0,
      44100,
      [
        { centerSeconds: 2.0, amplitude: 0.6 },
        { centerSeconds: 5.5, amplitude: 0.7 },
        { centerSeconds: 8.0, amplitude: 0.5 },
      ],
      2
    );

    const startedAt = performance.now();
    const first = detectShotsCore({
      pcmChannels: audio.pcmChannels,
      sampleRateHz: audio.sampleRateHz,
      channelCount: audio.channelCount,
      durationSeconds: audio.durationSeconds,
      thresholdLevel: DEFAULT_THRESHOLD_LEVEL,
    });
    const elapsedMs = performance.now() - startedAt;

    const second = detectShotsCore({
      pcmChannels: audio.pcmChannels,
      sampleRateHz: audio.sampleRateHz,
      channelCount: audio.channelCount,
      durationSeconds: audio.durationSeconds,
      thresholdLevel: DEFAULT_THRESHOLD_LEVEL,
    });

    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.value).toHaveLength(3);
      expect(second.value).toEqual(first.value);
    }
    expect(elapsedMs).toBeLessThan(2000);
  });
});
