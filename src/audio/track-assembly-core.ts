import {
  FADE_DURATION_MS,
  GAP_SILENCE_SECONDS,
  type AudioProcessingError,
  type Result,
  type ShotSegment,
} from '../types/audio';

const WAV_HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2;
const MIN_FADE_DURATION_MS = 5;
const MAX_FADE_DURATION_MS = 15;

export interface AssembleTrackCoreInput {
  pcmChannels: readonly Float32Array[];
  sampleRateHz: number;
  channelCount: number;
  durationSeconds: number;
  segments: readonly ShotSegment[];
  sanitizedBaseName: string;
  gapSilenceSeconds?: number;
  fadeDurationMs?: number;
}

export interface AssembleTrackCoreOutput {
  wavBuffer: ArrayBuffer;
  downloadFileName: string;
  durationSeconds: number;
  segmentCount: number;
  wavByteLength: number;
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

function resolveGapSilenceSeconds(value: number | undefined): number {
  if (value !== undefined && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return GAP_SILENCE_SECONDS;
}

function resolveFadeDurationMs(value: number | undefined): number {
  if (value !== undefined && Number.isFinite(value)) {
    return Math.min(MAX_FADE_DURATION_MS, Math.max(MIN_FADE_DURATION_MS, value));
  }
  return FADE_DURATION_MS;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

function floatToInt16(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample));
  return clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
}

function encodePcm16Wav(channels: readonly Float32Array[], sampleRateHz: number): ArrayBuffer {
  const channelCount = channels.length;
  const frameCount = channels[0].length;
  const dataByteLength = frameCount * channelCount * BYTES_PER_SAMPLE;
  const buffer = new ArrayBuffer(WAV_HEADER_BYTES + dataByteLength);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channelCount, true);
  view.setUint32(24, sampleRateHz, true);
  view.setUint32(28, sampleRateHz * channelCount * BYTES_PER_SAMPLE, true);
  view.setUint16(32, channelCount * BYTES_PER_SAMPLE, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = WAV_HEADER_BYTES;
  for (let i = 0; i < frameCount; i += 1) {
    for (let ch = 0; ch < channelCount; ch += 1) {
      view.setInt16(offset, floatToInt16(channels[ch][i]), true);
      offset += BYTES_PER_SAMPLE;
    }
  }

  return buffer;
}

/**
 * Validates PCM and segment inputs for track assembly (C-03 / SD-05: all errors converge to PROCESSING_FAILED).
 */
export function validateAssembleInput(
  input: Pick<
    AssembleTrackCoreInput,
    'pcmChannels' | 'sampleRateHz' | 'channelCount' | 'durationSeconds' | 'segments'
  >
): AudioProcessingError | null {
  const { pcmChannels, sampleRateHz, channelCount, durationSeconds, segments } = input;

  if (segments.length === 0) {
    return {
      code: 'PROCESSING_FAILED',
      message: '結合対象のショット区間がありません。',
    };
  }

  if (pcmChannels.length === 0) {
    return {
      code: 'PROCESSING_FAILED',
      message: '音声データの形式が不正なためトラックを生成できませんでした。',
    };
  }

  for (let ch = 0; ch < pcmChannels.length; ch += 1) {
    if (isChannelDetached(pcmChannels[ch])) {
      return {
        code: 'PROCESSING_FAILED',
        message: '音声データのバッファが無効化されているためトラックを生成できませんでした。',
      };
    }
  }

  if (
    !Number.isFinite(sampleRateHz) ||
    sampleRateHz <= 0 ||
    !Number.isFinite(channelCount) ||
    channelCount <= 0 ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0 ||
    pcmChannels.length !== channelCount
  ) {
    return {
      code: 'PROCESSING_FAILED',
      message: '音声データの形式が不正なためトラックを生成できませんでした。',
    };
  }

  const expectedLength = pcmChannels[0].length;
  if (expectedLength === 0) {
    return {
      code: 'PROCESSING_FAILED',
      message: '音声サンプルが空のためトラックを生成できませんでした。',
    };
  }

  for (let ch = 1; ch < pcmChannels.length; ch += 1) {
    if (pcmChannels[ch].length !== expectedLength) {
      return {
        code: 'PROCESSING_FAILED',
        message: '音声チャンネルの長さが一致しないためトラックを生成できませんでした。',
      };
    }
  }

  return null;
}

/**
 * Pure, browser-API-independent track assembly and 16-bit PCM RIFF/WAVE encoder (BR3.1 - BR3.3, BR4.1, SD-05, SD-06).
 */
export function assembleTrackCore(
  input: AssembleTrackCoreInput
): Result<AssembleTrackCoreOutput, AudioProcessingError> {
  const validationError = validateAssembleInput(input);
  if (validationError !== null) {
    return { ok: false, error: validationError };
  }

  const { pcmChannels, sampleRateHz, segments, sanitizedBaseName } = input;
  const channelCount = pcmChannels.length;
  const totalInputSamples = pcmChannels[0].length;
  const gapSilenceSeconds = resolveGapSilenceSeconds(input.gapSilenceSeconds);
  const fadeDurationMs = resolveFadeDurationMs(input.fadeDurationMs);

  const sortedSegments = [...segments].sort(
    (a, b) => a.startSeconds - b.startSeconds || a.endSeconds - b.endSeconds
  );

  const rawRanges: Array<{ startSample: number; endSample: number }> = [];
  for (const seg of sortedSegments) {
    if (!Number.isFinite(seg.startSeconds) || !Number.isFinite(seg.endSeconds)) {
      continue;
    }
    const startSample = Math.max(
      0,
      Math.min(totalInputSamples, Math.floor(seg.startSeconds * sampleRateHz))
    );
    const endSample = Math.max(
      0,
      Math.min(totalInputSamples, Math.ceil(seg.endSeconds * sampleRateHz))
    );
    if (endSample > startSample) {
      rawRanges.push({ startSample, endSample });
    }
  }

  if (rawRanges.length === 0) {
    return {
      ok: false,
      error: {
        code: 'PROCESSING_FAILED',
        message: '切り出し可能な音声サンプルが見つかりませんでした。',
      },
    };
  }

  // Merge overlapping or adjacent ranges (next.startSample <= current.endSample, BR3.1).
  const mergedRanges: Array<{ startSample: number; endSample: number }> = [
    { startSample: rawRanges[0].startSample, endSample: rawRanges[0].endSample },
  ];
  for (let i = 1; i < rawRanges.length; i += 1) {
    const next = rawRanges[i];
    const current = mergedRanges[mergedRanges.length - 1];
    if (next.startSample <= current.endSample) {
      current.endSample = Math.max(current.endSample, next.endSample);
    } else {
      mergedRanges.push({ startSample: next.startSample, endSample: next.endSample });
    }
  }

  const gapSamples = Math.round(gapSilenceSeconds * sampleRateHz);
  const targetFadeSamples = Math.round((fadeDurationMs / 1000) * sampleRateHz);

  let outputFrameCount = 0;
  for (let idx = 0; idx < mergedRanges.length; idx += 1) {
    outputFrameCount += mergedRanges[idx].endSample - mergedRanges[idx].startSample;
    if (idx < mergedRanges.length - 1) {
      outputFrameCount += gapSamples;
    }
  }

  const outputChannels = Array.from(
    { length: channelCount },
    () => new Float32Array(outputFrameCount)
  );

  let writeCursor = 0;
  for (let idx = 0; idx < mergedRanges.length; idx += 1) {
    const { startSample, endSample } = mergedRanges[idx];
    const segmentLength = endSample - startSample;
    const fadeSamples = Math.min(Math.floor(segmentLength / 2), targetFadeSamples);

    for (let i = 0; i < segmentLength; i += 1) {
      let gain = 1;
      if (fadeSamples > 0) {
        if (i < fadeSamples) {
          gain = i / fadeSamples;
        } else if (i >= segmentLength - fadeSamples) {
          gain = (segmentLength - 1 - i) / fadeSamples;
        }
      }

      for (let ch = 0; ch < channelCount; ch += 1) {
        outputChannels[ch][writeCursor + i] = pcmChannels[ch][startSample + i] * gain;
      }
    }

    writeCursor += segmentLength;
    if (idx < mergedRanges.length - 1) {
      writeCursor += gapSamples;
    }
  }

  const wavBuffer = encodePcm16Wav(outputChannels, sampleRateHz);

  return {
    ok: true,
    value: {
      wavBuffer,
      downloadFileName: `${sanitizedBaseName}_shots.wav`,
      durationSeconds: outputFrameCount / sampleRateHz,
      segmentCount: mergedRanges.length,
      wavByteLength: wavBuffer.byteLength,
    },
  };
}
