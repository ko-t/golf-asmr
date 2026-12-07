import {
  MAX_FILE_SIZE_BYTES,
  type AudioIngestion,
  type AudioProcessingError,
  type DecodedAudio,
  type Result,
  type SourceAudio,
} from '../types/audio';
import { sanitizeBaseName } from './sanitize-filename';

interface DecodedCacheEntry {
  sourceAudioId: string;
  decoded: DecodedAudio;
}

let idSequence = 0;

function createUniqueId(prefix: string): string {
  idSequence += 1;
  return `${prefix}-${Date.now()}-${idSequence}`;
}

function isChannelUsable(channel: Float32Array): boolean {
  const buffer = channel.buffer as ArrayBuffer & { detached?: boolean };
  return buffer.detached !== true && channel.byteLength > 0;
}

export class WebAudioIngestion implements AudioIngestion {
  private audioContext: AudioContext | null = null;
  private cache: DecodedCacheEntry | null = null;

  validateFileList(files: readonly File[]): Result<SourceAudio, AudioProcessingError> {
    if (files.length === 0) {
      return {
        ok: false,
        error: {
          code: 'EMPTY_FILE',
          message: '音声ファイルが選択されていません。',
        },
      };
    }

    if (files.length > 1) {
      return {
        ok: false,
        error: {
          code: 'MULTIPLE_FILES',
          message: '音声ファイルは 1 つだけ選択してください。',
        },
      };
    }

    const file = files[0];
    if (file.size === 0) {
      return {
        ok: false,
        error: {
          code: 'EMPTY_FILE',
          message: '選択されたファイルは空（0 バイト）です。別の音声ファイルを選択してください。',
        },
      };
    }

    if (file.size > MAX_FILE_SIZE_BYTES) {
      return {
        ok: false,
        error: {
          code: 'FILE_TOO_LARGE',
          message:
            'ファイルサイズが上限（48 MiB）を超えています。48 MiB 以下の音声ファイルを選択してください。',
        },
      };
    }

    return {
      ok: true,
      value: {
        sourceAudioId: createUniqueId('src'),
        originalFileName: file.name,
        sanitizedBaseName: sanitizeBaseName(file.name),
        fileSizeBytes: file.size,
        mimeType: file.type,
      },
    };
  }

  async decodeOrGetCached(
    file: File,
    source: SourceAudio
  ): Promise<Result<DecodedAudio, AudioProcessingError>> {
    if (this.cache !== null && this.cache.sourceAudioId === source.sourceAudioId) {
      const channels = this.cache.decoded.pcmChannels;
      const isValidCache = channels.length > 0 && channels.every((ch) => isChannelUsable(ch));
      if (!isValidCache) {
        this.cache = null;
        return {
          ok: false,
          error: {
            code: 'PROCESSING_FAILED',
            message:
              'キャッシュされた音声データが利用できなくなりました。ファイルを再選択してもう一度お試しください。',
          },
        };
      }
      return { ok: true, value: this.cache.decoded };
    }

    // Drop previous file cache immediately before decoding a new file (ADR-002).
    this.cache = null;

    if (typeof AudioContext === 'undefined') {
      return {
        ok: false,
        error: {
          code: 'UNSUPPORTED_BROWSER',
          message:
            'このブラウザは Web Audio API に対応していません。PC 版 Google Chrome の最新版をご利用ください。',
        },
      };
    }

    if (this.audioContext === null) {
      this.audioContext = new AudioContext();
    }

    let audioBuffer: AudioBuffer;
    try {
      const arrayBuffer = await file.arrayBuffer();
      audioBuffer = await this.audioContext.decodeAudioData(arrayBuffer);
    } catch (cause) {
      this.cache = null;
      return {
        ok: false,
        error: {
          code: 'DECODE_FAILED',
          message:
            '音声ファイルを読み込めませんでした。対応形式（M4A / WAV / MP3）の正常な音声ファイルか確認してください。',
          cause,
        },
      };
    }

    if (
      audioBuffer.duration <= 0 ||
      audioBuffer.length === 0 ||
      audioBuffer.numberOfChannels === 0
    ) {
      this.cache = null;
      return {
        ok: false,
        error: {
          code: 'ZERO_DURATION',
          message: '再生時間が 0 秒の音声ファイルは処理できません。',
        },
      };
    }

    const pcmChannels: Float32Array[] = [];
    for (let ch = 0; ch < audioBuffer.numberOfChannels; ch += 1) {
      pcmChannels.push(new Float32Array(audioBuffer.getChannelData(ch)));
    }

    if (pcmChannels.length === 0 || !pcmChannels.every((ch) => isChannelUsable(ch))) {
      this.cache = null;
      return {
        ok: false,
        error: {
          code: 'PROCESSING_FAILED',
          message: 'デコード済み音声データの構築に失敗しました。別の音声ファイルでお試しください。',
        },
      };
    }

    const decoded: DecodedAudio = {
      decodedAudioId: createUniqueId('dec'),
      sourceAudioId: source.sourceAudioId,
      sampleRateHz: audioBuffer.sampleRate,
      channelCount: audioBuffer.numberOfChannels,
      durationSeconds: audioBuffer.duration,
      pcmChannels,
    };

    this.cache = {
      sourceAudioId: source.sourceAudioId,
      decoded,
    };

    return { ok: true, value: decoded };
  }

  clearCache(): void {
    this.cache = null;
  }
}

export function createAudioIngestion(): AudioIngestion {
  return new WebAudioIngestion();
}
