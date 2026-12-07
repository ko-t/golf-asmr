import {
  DEFAULT_THRESHOLD_LEVEL,
  POST_SHOT_SECONDS,
  PRE_SHOT_SECONDS,
  type AudioProcessingError,
  type Result,
  type ShotSegment,
} from '../types/audio';

const WINDOW_SECONDS = 0.02;
const HOP_SECONDS = 0.01;

export interface DetectShotsCoreInput {
  pcmChannels: readonly Float32Array[];
  sampleRateHz: number;
  channelCount: number;
  durationSeconds: number;
  thresholdLevel: number;
  preShotSeconds?: number;
  postShotSeconds?: number;
}

function isChannelDetached(channel: Float32Array): boolean {
  const buffer = channel.buffer as ArrayBuffer & { detached?: boolean };
  if (typeof buffer.detached === 'boolean') {
    return buffer.detached;
  }
  try {
    buffer.slice(0, 0);
    return false;
  } catch {
    return true;
  }
}

export function clampThresholdLevel(level: number): number {
  if (!Number.isFinite(level)) {
    return DEFAULT_THRESHOLD_LEVEL;
  }
  return Math.min(100, Math.max(1, Math.round(level)));
}

export function calculateRmsThreshold(thresholdLevel: number): number {
  const clampedLevel = clampThresholdLevel(thresholdLevel);
  return 0.005 * Math.pow(100, (clampedLevel - 1) / 99);
}

function resolveNonNegativeOrDefault(value: number | undefined, fallback: number): number {
  if (value !== undefined && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return fallback;
}

function computeFrameRms(
  pcmChannels: readonly Float32Array[],
  frameStart: number,
  frameEnd: number
): number {
  const channelCount = pcmChannels.length;
  const sampleCount = frameEnd - frameStart;
  if (channelCount === 0 || sampleCount <= 0) {
    return 0;
  }

  let sumSquares = 0;
  for (let i = frameStart; i < frameEnd; i += 1) {
    let sampleSum = 0;
    for (let ch = 0; ch < channelCount; ch += 1) {
      sampleSum += pcmChannels[ch][i];
    }
    const monoSample = sampleSum / channelCount;
    sumSquares += monoSample * monoSample;
  }

  return Math.sqrt(sumSquares / sampleCount);
}

/**
 * Validates PCM inputs for shot detection in the strict priority order defined by BR2.2 / SD-05.
 */
export function validateDetectInput(
  input: Pick<
    DetectShotsCoreInput,
    'pcmChannels' | 'sampleRateHz' | 'channelCount' | 'durationSeconds'
  >
): AudioProcessingError | null {
  const { pcmChannels, sampleRateHz, channelCount, durationSeconds } = input;

  // Priority 1: Any detached channel (including all channels detached) -> PROCESSING_FAILED
  for (let ch = 0; ch < pcmChannels.length; ch += 1) {
    if (isChannelDetached(pcmChannels[ch])) {
      return {
        code: 'PROCESSING_FAILED',
        message: '音声データのバッファが無効化されているため検出を実行できませんでした。',
      };
    }
  }

  // Priority 2: durationSeconds <= 0, or all non-detached channels have length === 0 -> ZERO_DURATION
  if (
    (Number.isFinite(durationSeconds) && durationSeconds <= 0) ||
    (pcmChannels.length > 0 && pcmChannels.every((ch) => ch.length === 0))
  ) {
    return {
      code: 'ZERO_DURATION',
      message: '再生時間が 0 秒のためショットを検出できません。',
    };
  }

  // Priority 3: Invalid sampleRateHz / channelCount / channel array shape / length mismatch -> PROCESSING_FAILED
  if (
    !Number.isFinite(durationSeconds) ||
    !Number.isFinite(sampleRateHz) ||
    sampleRateHz <= 0 ||
    !Number.isFinite(channelCount) ||
    channelCount <= 0 ||
    pcmChannels.length === 0 ||
    pcmChannels.length !== channelCount
  ) {
    return {
      code: 'PROCESSING_FAILED',
      message: '音声データの形式が不正なためショット検出を実行できませんでした。',
    };
  }

  const expectedLength = pcmChannels[0].length;
  for (let ch = 1; ch < pcmChannels.length; ch += 1) {
    if (pcmChannels[ch].length !== expectedLength) {
      return {
        code: 'PROCESSING_FAILED',
        message: '音声チャンネルの長さが一致しないためショット検出を実行できませんでした。',
      };
    }
  }

  return null;
}

/**
 * Pure, browser-API-independent shot detection core (BR2.1 - BR2.4, SD-05).
 */
export function detectShotsCore(
  input: DetectShotsCoreInput
): Result<ShotSegment[], AudioProcessingError> {
  const validationError = validateDetectInput(input);
  if (validationError !== null) {
    return { ok: false, error: validationError };
  }

  const { pcmChannels, sampleRateHz, durationSeconds, thresholdLevel } = input;
  const totalSamples = pcmChannels[0].length;
  const clampedLevel = clampThresholdLevel(thresholdLevel);
  const rmsThreshold = calculateRmsThreshold(clampedLevel);
  const preShotSeconds = resolveNonNegativeOrDefault(input.preShotSeconds, PRE_SHOT_SECONDS);
  const postShotSeconds = resolveNonNegativeOrDefault(input.postShotSeconds, POST_SHOT_SECONDS);

  const windowSamples = Math.max(1, Math.round(sampleRateHz * WINDOW_SECONDS));
  const hopSamples = Math.max(1, Math.round(sampleRateHz * HOP_SECONDS));
  // Strict 1.5s cooldown expressed in integer doubled-sample units (no floating-point epsilon).
  const cooldownTwice = 3 * sampleRateHz;

  const segments: ShotSegment[] = [];
  let lastCenterTwice: number | null = null;
  let inAboveRun = false;
  let runMaxRms = -1;
  let runCenterTwice = 0;

  const flushCandidate = (): void => {
    if (!inAboveRun) {
      return;
    }
    inAboveRun = false;

    if (lastCenterTwice !== null && runCenterTwice - lastCenterTwice < cooldownTwice) {
      return;
    }

    lastCenterTwice = runCenterTwice;
    const rawPeakSeconds = runCenterTwice / (2 * sampleRateHz);
    const peakTimestampSeconds = Math.max(0.0, Math.min(durationSeconds, rawPeakSeconds));
    const startSeconds = Math.max(0.0, peakTimestampSeconds - preShotSeconds);
    const endSeconds = Math.min(durationSeconds, peakTimestampSeconds + postShotSeconds);

    segments.push({
      segmentId: `seg-${segments.length + 1}`,
      peakTimestampSeconds,
      startSeconds,
      endSeconds,
      thresholdLevel: clampedLevel,
    });
  };

  if (totalSamples < windowSamples) {
    // Audio shorter than one 20ms window is evaluated as a single full-length frame.
    const frameRms = computeFrameRms(pcmChannels, 0, totalSamples);
    if (frameRms >= rmsThreshold) {
      inAboveRun = true;
      runMaxRms = frameRms;
      runCenterTwice = totalSamples;
      flushCandidate();
    }
  } else {
    // Only full frames satisfying frameStart + windowSamples <= totalSamples are scanned.
    for (let frameStart = 0; frameStart + windowSamples <= totalSamples; frameStart += hopSamples) {
      const frameEnd = frameStart + windowSamples;
      const frameRms = computeFrameRms(pcmChannels, frameStart, frameEnd);

      if (frameRms >= rmsThreshold) {
        const frameCenterTwice = 2 * frameStart + windowSamples;
        if (!inAboveRun) {
          inAboveRun = true;
          runMaxRms = frameRms;
          runCenterTwice = frameCenterTwice;
        } else if (frameRms > runMaxRms) {
          runMaxRms = frameRms;
          runCenterTwice = frameCenterTwice;
        }
      } else if (inAboveRun) {
        flushCandidate();
      }
    }

    if (inAboveRun) {
      flushCandidate();
    }
  }

  return { ok: true, value: segments };
}
