import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAudioIngestion } from '../audio-ingestion';
import { sanitizeBaseName } from '../sanitize-filename';
import { FALLBACK_BASENAME, MAX_FILE_SIZE_BYTES } from '../../types/audio';

function createMockAudioFile(name: string, sizeBytes: number, type = 'audio/wav'): File {
  const content = sizeBytes > 0 ? new Uint8Array([1, 2, 3, 4]) : new Uint8Array([]);
  const file = new File([content], name, { type });
  if (file.size !== sizeBytes) {
    Object.defineProperty(file, 'size', { value: sizeBytes });
  }
  if (typeof file.arrayBuffer !== 'function') {
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => content.buffer.slice(0),
    });
  }
  return file;
}

function createFakeAudioBuffer(
  sampleRate = 44100,
  channels: Float32Array[] = [new Float32Array([0.1, -0.1, 0.2, -0.2])]
): AudioBuffer {
  const length = channels[0]?.length ?? 0;
  return {
    sampleRate,
    length,
    duration: length / sampleRate,
    numberOfChannels: channels.length,
    getChannelData: (channel: number) => channels[channel],
  } as unknown as AudioBuffer;
}

function detachBuffer(buffer: ArrayBufferLike): void {
  const ab = buffer as ArrayBuffer & { transfer?: () => ArrayBuffer };
  if (typeof ab.transfer === 'function') {
    ab.transfer();
    return;
  }
  structuredClone(ab, { transfer: [ab] });
}

describe('sanitizeBaseName', () => {
  it('通常のファイル名・日本語ファイル名・複数ドットファイル名から最終拡張子のみを1回除去する', () => {
    expect(sanitizeBaseName('driving-range.m4a')).toBe('driving-range');
    expect(sanitizeBaseName('打ちっぱなし_2026.wav')).toBe('打ちっぱなし_2026');
    expect(sanitizeBaseName('session.2026.12.05.mp3')).toBe('session.2026.12.05');
    expect(sanitizeBaseName('no-extension')).toBe('no-extension');
  });

  it('先頭ドットのみのファイル名（.m4a）は拡張子除去しない', () => {
    expect(sanitizeBaseName('.m4a')).toBe('.m4a');
    expect(sanitizeBaseName('.hidden')).toBe('.hidden');
  });

  it('OS 禁止文字および ASCII 制御文字を _ へ置換する', () => {
    expect(sanitizeBaseName('a/b\\c:d*e?f"g<h>i|j.wav')).toBe('a_b_c_d_e_f_g_h_i_j');
    expect(sanitizeBaseName('shot\u0000\u0007\u001f\u007ftrack.m4a')).toBe('shot____track');
    expect(sanitizeBaseName('<script>alert(1)</script>.wav')).toBe('_script_alert(1)__script_');
  });

  it('前後空白・末尾の連続ドットと空白を繰り返し除去する', () => {
    expect(sanitizeBaseName('  my range ...  .wav')).toBe('my range');
    expect(sanitizeBaseName('  track. . ..wav')).toBe('track');
  });

  it('空文字・ドットのみ・アンダースコアのみになる場合は shot-track へフォールバックする', () => {
    expect(sanitizeBaseName('')).toBe(FALLBACK_BASENAME);
    expect(sanitizeBaseName('   .wav')).toBe(FALLBACK_BASENAME);
    expect(sanitizeBaseName('....wav')).toBe(FALLBACK_BASENAME);
    expect(sanitizeBaseName('::/**?.m4a')).toBe(FALLBACK_BASENAME);
    expect(sanitizeBaseName('___.wav')).toBe(FALLBACK_BASENAME);
  });
});

describe('AudioIngestion', () => {
  const originalAudioContext = globalThis.AudioContext;

  afterEach(() => {
    if (originalAudioContext === undefined) {
      Reflect.deleteProperty(globalThis, 'AudioContext');
    } else {
      globalThis.AudioContext = originalAudioContext;
    }
    vi.restoreAllMocks();
  });

  it('正常な音声ファイルを検証してサニタイズ済み SourceAudio を返す', () => {
    const ingestion = createAudioIngestion();
    const file = createMockAudioFile('driving-range.m4a', 1024, 'audio/mp4');

    const result = ingestion.validateFileList([file]);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.originalFileName).toBe('driving-range.m4a');
      expect(result.value.sanitizedBaseName).toBe('driving-range');
      expect(result.value.fileSizeBytes).toBe(1024);
      expect(result.value.mimeType).toBe('audio/mp4');
      expect(result.value.sourceAudioId).toBeTruthy();
    }

    const multiResult = ingestion.validateFileList([file, createMockAudioFile('second.wav', 100)]);
    expect(multiResult.ok).toBe(false);
    if (!multiResult.ok) {
      expect(multiResult.error.code).toBe('MULTIPLE_FILES');
    }
  });

  it('0 バイトファイルおよび空リストを EMPTY_FILE で拒否し、1 バイトは受理する', () => {
    const ingestion = createAudioIngestion();
    const emptyFile = createMockAudioFile('empty.m4a', 0);
    const oneByteFile = createMockAudioFile('tiny.m4a', 1);

    const zeroResult = ingestion.validateFileList([emptyFile]);
    expect(zeroResult.ok).toBe(false);
    if (!zeroResult.ok) {
      expect(zeroResult.error.code).toBe('EMPTY_FILE');
    }

    const emptyListResult = ingestion.validateFileList([]);
    expect(emptyListResult.ok).toBe(false);
    if (!emptyListResult.ok) {
      expect(emptyListResult.error.code).toBe('EMPTY_FILE');
    }

    const oneByteResult = ingestion.validateFileList([oneByteFile]);
    expect(oneByteResult.ok).toBe(true);
    if (oneByteResult.ok) {
      expect(oneByteResult.value.sanitizedBaseName).toBe('tiny');
    }
  });

  it('48 MiB ちょうどは許可し 48 MiB 超過は FILE_TOO_LARGE で拒否する', () => {
    const ingestion = createAudioIngestion();
    const exactLimitFile = createMockAudioFile('limit.m4a', MAX_FILE_SIZE_BYTES);
    const overLimitFile = createMockAudioFile('over.m4a', MAX_FILE_SIZE_BYTES + 1);

    const allowedResult = ingestion.validateFileList([exactLimitFile]);
    expect(allowedResult.ok).toBe(true);

    const rejectedResult = ingestion.validateFileList([overLimitFile]);
    expect(rejectedResult.ok).toBe(false);
    if (!rejectedResult.ok) {
      expect(rejectedResult.error.code).toBe('FILE_TOO_LARGE');
    }
  });

  it('同一ファイルでの再デコードはキャッシュヒットし decodeAudioData を再実行しない', async () => {
    const decodeAudioData = vi.fn(async () => createFakeAudioBuffer());
    const audioContextCtor = vi.fn(function FakeAudioContext(this: unknown) {
      return { decodeAudioData };
    });
    globalThis.AudioContext = audioContextCtor as unknown as typeof AudioContext;

    const ingestion = createAudioIngestion();
    const file = createMockAudioFile('session1.m4a', 2048);
    const validated = ingestion.validateFileList([file]);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const first = await ingestion.decodeOrGetCached(file, validated.value);
    const second = await ingestion.decodeOrGetCached(file, validated.value);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.value).toBe(first.value);
    }
    expect(decodeAudioData).toHaveBeenCalledTimes(1);
    expect(audioContextCtor).toHaveBeenCalledTimes(1);
  });

  it('別ファイル差し替え時は旧キャッシュを破棄し単一 AudioContext を再利用する', async () => {
    let callCount = 0;
    const decodeAudioData = vi.fn(async () => {
      callCount += 1;
      return createFakeAudioBuffer(44100, [new Float32Array([callCount * 0.1, callCount * 0.2])]);
    });
    const audioContextCtor = vi.fn(function FakeAudioContext(this: unknown) {
      return { decodeAudioData };
    });
    globalThis.AudioContext = audioContextCtor as unknown as typeof AudioContext;

    const ingestion = createAudioIngestion();
    const fileA = createMockAudioFile('a.wav', 100);
    const fileB = createMockAudioFile('b.wav', 100);
    const srcA = ingestion.validateFileList([fileA]);
    const srcB = ingestion.validateFileList([fileB]);
    expect(srcA.ok && srcB.ok).toBe(true);
    if (!srcA.ok || !srcB.ok) return;

    const decodedA = await ingestion.decodeOrGetCached(fileA, srcA.value);
    const decodedB = await ingestion.decodeOrGetCached(fileB, srcB.value);
    const decodedAAgain = await ingestion.decodeOrGetCached(fileA, srcA.value);

    expect(decodedA.ok && decodedB.ok && decodedAAgain.ok).toBe(true);
    expect(decodeAudioData).toHaveBeenCalledTimes(3);
    expect(audioContextCtor).toHaveBeenCalledTimes(1);
  });

  it('detach 済みキャッシュを検知したら破棄して PROCESSING_FAILED を返す', async () => {
    const decodeAudioData = vi.fn(async () => createFakeAudioBuffer());
    globalThis.AudioContext = vi.fn(function FakeAudioContext(this: unknown) {
      return { decodeAudioData };
    }) as unknown as typeof AudioContext;

    const ingestion = createAudioIngestion();
    const file = createMockAudioFile('detached.wav', 1024);
    const src = ingestion.validateFileList([file]);
    expect(src.ok).toBe(true);
    if (!src.ok) return;

    const first = await ingestion.decodeOrGetCached(file, src.value);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    // Simulate a detached buffer (e.g., abnormal worker crash)
    detachBuffer(first.value.pcmChannels[0].buffer);

    const second = await ingestion.decodeOrGetCached(file, src.value);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('PROCESSING_FAILED');
    }

    // Subsequent call after cache invalidation re-decodes cleanly
    const third = await ingestion.decodeOrGetCached(file, src.value);
    expect(third.ok).toBe(true);
    expect(decodeAudioData).toHaveBeenCalledTimes(2);
  });

  it('0 秒音声を ZERO_DURATION で拒否しキャッシュを保持しない', async () => {
    const decodeAudioData = vi
      .fn<() => Promise<AudioBuffer>>()
      .mockResolvedValueOnce(createFakeAudioBuffer(44100, [new Float32Array(0)]))
      .mockResolvedValueOnce(createFakeAudioBuffer());
    globalThis.AudioContext = vi.fn(function FakeAudioContext(this: unknown) {
      return { decodeAudioData };
    }) as unknown as typeof AudioContext;

    const ingestion = createAudioIngestion();
    const file = createMockAudioFile('zero.wav', 100);
    const src = ingestion.validateFileList([file]);
    expect(src.ok).toBe(true);
    if (!src.ok) return;

    const first = await ingestion.decodeOrGetCached(file, src.value);
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.error.code).toBe('ZERO_DURATION');
    }

    const second = await ingestion.decodeOrGetCached(file, src.value);
    expect(second.ok).toBe(true);
    expect(decodeAudioData).toHaveBeenCalledTimes(2);
  });

  it('clearCache・デコード失敗時のキャッシュ破棄および非対応ブラウザ検知を行う', async () => {
    const decodeAudioData = vi
      .fn<() => Promise<AudioBuffer>>()
      .mockResolvedValueOnce(createFakeAudioBuffer())
      .mockRejectedValueOnce(new Error('corrupt audio'));
    globalThis.AudioContext = vi.fn(function FakeAudioContext(this: unknown) {
      return { decodeAudioData };
    }) as unknown as typeof AudioContext;

    const ingestion = createAudioIngestion();
    const fileA = createMockAudioFile('ok.wav', 100);
    const srcA = ingestion.validateFileList([fileA]);
    expect(srcA.ok).toBe(true);
    if (!srcA.ok) return;

    const okDecoded = await ingestion.decodeOrGetCached(fileA, srcA.value);
    expect(okDecoded.ok).toBe(true);

    ingestion.clearCache();

    const failedDecoded = await ingestion.decodeOrGetCached(fileA, srcA.value);
    expect(failedDecoded.ok).toBe(false);
    if (!failedDecoded.ok) {
      expect(failedDecoded.error.code).toBe('DECODE_FAILED');
      expect(failedDecoded.error.cause).toBeInstanceOf(Error);
    }
    expect(decodeAudioData).toHaveBeenCalledTimes(2);

    // Non-supported browser (AudioContext undefined)
    Reflect.deleteProperty(globalThis, 'AudioContext');
    const unsupportedIngestion = createAudioIngestion();
    const unsupportedResult = await unsupportedIngestion.decodeOrGetCached(fileA, srcA.value);
    expect(unsupportedResult.ok).toBe(false);
    if (!unsupportedResult.ok) {
      expect(unsupportedResult.error.code).toBe('UNSUPPORTED_BROWSER');
    }
  });
});
