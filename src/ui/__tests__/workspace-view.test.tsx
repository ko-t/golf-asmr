import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceController } from '../../controller/workspace-controller';
import {
  MAX_FILE_SIZE_BYTES,
  type AudioIngestion,
  type DecodedAudio,
  type ShotDetector,
  type TrackAssembler,
} from '../../types/audio';
import { WorkspaceView } from '../workspace-view';

function createMockFile(name: string, sizeBytes = 128, type = 'audio/wav'): File {
  const bytes = sizeBytes > 0 ? new Uint8Array([1, 2, 3, 4]) : new Uint8Array([]);
  const file = new File([bytes], name, { type });
  if (file.size !== sizeBytes) {
    Object.defineProperty(file, 'size', { value: sizeBytes });
  }
  if (typeof file.arrayBuffer !== 'function') {
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => bytes.buffer.slice(0),
    });
  }
  return file;
}

function createPulseAudioBuffer(sampleRate = 8000): AudioBuffer {
  const totalSamples = sampleRate * 4;
  const pcm = new Float32Array(totalSamples);
  const start = Math.round(1.5 * sampleRate);
  const end = Math.round(1.52 * sampleRate);
  for (let i = start; i < end; i += 1) {
    pcm[i] = 0.7;
  }
  return {
    sampleRate,
    length: totalSamples,
    duration: 4.0,
    numberOfChannels: 1,
    getChannelData: () => pcm,
  } as unknown as AudioBuffer;
}

describe('WorkspaceView (単体・U1 統合テスト)', () => {
  const originalAudioContext = globalThis.AudioContext;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  let createObjectUrlSpy: ReturnType<typeof vi.fn>;
  let revokeObjectUrlSpy: ReturnType<typeof vi.fn>;
  let decodeAudioDataSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    decodeAudioDataSpy = vi.fn(async () => createPulseAudioBuffer());
    globalThis.AudioContext = vi.fn(function FakeAudioContext(this: unknown) {
      return { decodeAudioData: decodeAudioDataSpy };
    }) as unknown as typeof AudioContext;

    createObjectUrlSpy = vi.fn(() => 'blob:u1-e2e-track');
    revokeObjectUrlSpy = vi.fn();
    URL.createObjectURL = createObjectUrlSpy;
    URL.revokeObjectURL = revokeObjectUrlSpy;
  });

  afterEach(() => {
    cleanup();
    if (originalAudioContext === undefined) {
      Reflect.deleteProperty(globalThis, 'AudioContext');
    } else {
      globalThis.AudioContext = originalAudioContext;
    }
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it('初期描画でラベル関連付け・data-testid・初期無効コントロール・PrivacyFooter を表示する', () => {
    render(<WorkspaceView />);

    const fileInput = screen.getByLabelText('音声ファイルを選択');
    expect(fileInput).toBeInTheDocument();
    expect(fileInput).toHaveAttribute('data-testid', 'file-input');
    expect(fileInput).toBeEnabled();

    const slider = screen.getByTestId('threshold-slider');
    expect(slider).toBeDisabled();
    expect(slider).toHaveValue('30');
    expect(screen.getByTestId('threshold-value')).toHaveTextContent('現在値: 30 / 100');
    expect(screen.getByTestId('threshold-preset-low')).toBeDisabled();
    expect(screen.getByTestId('threshold-preset-standard')).toBeDisabled();
    expect(screen.getByTestId('threshold-preset-high')).toBeDisabled();

    const generateButton = screen.getByTestId('generate-button');
    expect(generateButton).toBeDisabled();
    expect(generateButton).toHaveTextContent('ショットトラックを作成');

    const footer = screen.getByTestId('privacy-footer');
    expect(footer).toBeInTheDocument();
    expect(footer).toHaveTextContent('外部サーバには一切送信されません');

    expect(screen.getByTestId('status-message')).toBeInTheDocument();
    expect(screen.queryByTestId('error-alert')).not.toBeInTheDocument();
    expect(screen.queryByTestId('result-audio-player')).not.toBeInTheDocument();
  });

  it('ファイル選択から生成・<audio controls> 再生・単独 WAV ダウンロード・アンマウント解放まで完了する', async () => {
    const { unmount } = render(<WorkspaceView />);

    const fileInput = screen.getByTestId('file-input');
    const file = createMockFile('golf-session.m4a', 1024, 'audio/mp4');
    fireEvent.change(fileInput, { target: { files: [file] } });

    expect(screen.getByTestId('selected-file-name')).toHaveTextContent('golf-session.m4a');

    const generateButton = screen.getByTestId('generate-button');
    expect(generateButton).toBeEnabled();
    fireEvent.click(generateButton);

    const player = await screen.findByTestId('result-audio-player');
    expect(player).toHaveAttribute('controls');
    expect(player).toHaveAttribute('src', 'blob:u1-e2e-track');
    expect(screen.getByTestId('status-message')).toHaveTextContent('1 件のショットを検出');
    expect(screen.getByTestId('result-summary')).toHaveAttribute('role', 'status');
    expect(screen.getByTestId('generate-button')).toHaveTextContent('この閾値で再生成');

    const downloadLink = screen.getByTestId('download-wav-link');
    expect(downloadLink.tagName).toBe('A');
    expect(downloadLink).toHaveAttribute('href', 'blob:u1-e2e-track');
    expect(downloadLink).toHaveAttribute('download', 'golf-session_shots.wav');
    expect(downloadLink.querySelector('button')).toBeNull();

    unmount();
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:u1-e2e-track');
  });

  it('<script> や <img onerror=...> を含むファイル名を XSS 安全にテキスト描画する', () => {
    const { container } = render(<WorkspaceView />);
    const maliciousName = '<script>alert("xss")</script><img src=x onerror=alert(1)>.m4a';

    const fileInput = screen.getByTestId('file-input');
    fireEvent.change(fileInput, { target: { files: [createMockFile(maliciousName, 256)] } });

    const fileNameEl = screen.getByTestId('selected-file-name');
    expect(fileNameEl.textContent).toContain(maliciousName);
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
  });

  it('0 バイトファイル選択時に role="alert" のエラー表示領域を表示する', () => {
    render(<WorkspaceView />);

    const fileInput = screen.getByTestId('file-input');
    fireEvent.change(fileInput, { target: { files: [createMockFile('empty.m4a', 0)] } });

    const alert = screen.getByTestId('error-alert');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.textContent).toContain('0 バイト');
  });

  it('処理中に aria-busy="true" を設定しボタンおよびファイル入力を無効化する', async () => {
    let releaseDecode!: () => void;
    const decodeDeferred = new Promise<void>((resolve) => {
      releaseDecode = resolve;
    });

    const decoded: DecodedAudio = {
      decodedAudioId: 'dec-1',
      sourceAudioId: 'src-1',
      sampleRateHz: 8000,
      channelCount: 1,
      durationSeconds: 2.0,
      pcmChannels: [new Float32Array(16000)],
    };
    const audioIngestion: AudioIngestion = {
      validateFileList: () => ({
        ok: true,
        value: {
          sourceAudioId: 'src-1',
          originalFileName: 'slow.wav',
          sanitizedBaseName: 'shot-track',
          fileSizeBytes: 128,
          mimeType: 'audio/wav',
        },
      }),
      decodeOrGetCached: async () => {
        await decodeDeferred;
        return { ok: true, value: decoded };
      },
      clearCache: () => {},
    };
    const shotDetector: ShotDetector = {
      detectShots: async () => ({ ok: true, value: [] }),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: async () => ({
        ok: false,
        error: { code: 'PROCESSING_FAILED', message: 'unused' },
      }),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {},
    });

    render(<WorkspaceView controller={controller} />);

    fireEvent.change(screen.getByTestId('file-input'), {
      target: { files: [createMockFile('slow.wav', 128)] },
    });
    fireEvent.click(screen.getByTestId('generate-button'));

    await waitFor(() => {
      expect(screen.getByTestId('generate-button')).toHaveAttribute('aria-busy', 'true');
    });
    expect(screen.getByTestId('generate-button')).toBeDisabled();
    expect(screen.getByTestId('file-input')).toBeDisabled();

    releaseDecode();

    await waitFor(() => {
      expect(screen.getByTestId('generate-button')).toHaveAttribute('aria-busy', 'false');
    });
    expect(screen.getByTestId('file-input')).toBeEnabled();
  });

  it('非対応ブラウザ時は操作を無効化し案内バナーを表示する', () => {
    Reflect.deleteProperty(globalThis, 'AudioContext');

    render(<WorkspaceView />);

    const notice = screen.getByTestId('browser-unsupported-notice');
    expect(notice).toBeInTheDocument();
    expect(notice).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('file-input')).toBeDisabled();
    expect(screen.getByTestId('generate-button')).toBeDisabled();
  });

  it('React StrictMode 下の二重エフェクト後でもファイル選択・生成・再生・アンマウント解放が動作する', async () => {
    const { unmount } = render(
      <StrictMode>
        <WorkspaceView />
      </StrictMode>
    );

    const fileInput = screen.getByTestId('file-input');
    fireEvent.change(fileInput, {
      target: { files: [createMockFile('strict-mode.m4a', 512, 'audio/mp4')] },
    });

    expect(screen.getByTestId('selected-file-name')).toHaveTextContent('strict-mode.m4a');

    const generateButton = screen.getByTestId('generate-button');
    expect(generateButton).toBeEnabled();
    fireEvent.click(generateButton);

    const player = await screen.findByTestId('result-audio-player');
    expect(player).toHaveAttribute('src', 'blob:u1-e2e-track');

    unmount();
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:u1-e2e-track');
  });

  it('AudioDropzone でドラッグ状態切替・単一ドロップ受付・複数ファイルドロップ拒否が動作する', () => {
    render(<WorkspaceView />);

    const dropzone = screen.getByTestId('audio-dropzone');
    expect(dropzone).not.toHaveClass('is-drag-active');

    fireEvent.dragEnter(dropzone);
    expect(dropzone).toHaveClass('is-drag-active');

    fireEvent.dragOver(dropzone);
    expect(dropzone).toHaveClass('is-drag-active');

    fireEvent.dragLeave(dropzone);
    expect(dropzone).not.toHaveClass('is-drag-active');

    // Single file drop succeeds
    fireEvent.drop(dropzone, {
      dataTransfer: { files: [createMockFile('dropped-shot.wav', 512)] },
    });
    expect(screen.getByTestId('selected-file-name')).toHaveTextContent('dropped-shot.wav');
    expect(screen.getByTestId('generate-button')).toBeEnabled();

    // Multiple files drop shows role="alert" error and disables controls
    fireEvent.drop(dropzone, {
      dataTransfer: {
        files: [createMockFile('one.wav', 128), createMockFile('two.wav', 128)],
      },
    });
    const alert = screen.getByTestId('error-alert');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('threshold-slider')).toBeDisabled();
    expect(screen.getByTestId('generate-button')).toBeDisabled();
  });

  it('処理中（disabled）時は AudioDropzone へのドロップを無視する', async () => {
    let releaseDecode!: () => void;
    const decodeDeferred = new Promise<void>((resolve) => {
      releaseDecode = resolve;
    });

    const audioIngestion: AudioIngestion = {
      validateFileList: vi.fn((files: readonly File[]) => ({
        ok: true as const,
        value: {
          sourceAudioId: 'src-1',
          originalFileName: files[0].name,
          sanitizedBaseName: 'shot-track',
          fileSizeBytes: files[0].size,
          mimeType: files[0].type,
        },
      })),
      decodeOrGetCached: async () => {
        await decodeDeferred;
        return {
          ok: true,
          value: {
            decodedAudioId: 'dec-1',
            sourceAudioId: 'src-1',
            sampleRateHz: 8000,
            channelCount: 1,
            durationSeconds: 2.0,
            pcmChannels: [new Float32Array(16000)],
          },
        };
      },
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: async () => ({ ok: true, value: [] }),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: async () => ({
        ok: false,
        error: { code: 'PROCESSING_FAILED', message: 'unused' },
      }),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {},
    });

    render(<WorkspaceView controller={controller} />);

    fireEvent.change(screen.getByTestId('file-input'), {
      target: { files: [createMockFile('active.wav', 128)] },
    });
    fireEvent.click(screen.getByTestId('generate-button'));

    await waitFor(() => {
      expect(screen.getByTestId('generate-button')).toHaveAttribute('aria-busy', 'true');
    });

    const dropzone = screen.getByTestId('audio-dropzone');
    fireEvent.dragEnter(dropzone);
    expect(dropzone).not.toHaveClass('is-drag-active');
    fireEvent.drop(dropzone, {
      dataTransfer: { files: [createMockFile('ignored-drop.wav', 128)] },
    });

    expect(audioIngestion.validateFileList).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('selected-file-name')).toHaveTextContent('active.wav');

    releaseDecode();
    await waitFor(() => {
      expect(screen.getByTestId('generate-button')).toHaveAttribute('aria-busy', 'false');
    });
  });

  it('ThresholdControl のスライダーとプリセットボタンが即時反映され自動再生成されない', () => {
    const decodeSpy = vi.fn();
    const audioIngestion: AudioIngestion = {
      validateFileList: () => ({
        ok: true,
        value: {
          sourceAudioId: 'src-1',
          originalFileName: 'range.wav',
          sanitizedBaseName: 'range',
          fileSizeBytes: 256,
          mimeType: 'audio/wav',
        },
      }),
      decodeOrGetCached: decodeSpy,
      clearCache: vi.fn(),
    };
    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector: { detectShots: vi.fn() },
      trackAssembler: { assembleTrack: vi.fn() },
      yieldToPaint: async () => {},
    });

    render(<WorkspaceView controller={controller} />);

    fireEvent.change(screen.getByTestId('file-input'), {
      target: { files: [createMockFile('range.wav', 256)] },
    });

    const slider = screen.getByTestId('threshold-slider');
    const presetLow = screen.getByTestId('threshold-preset-low');
    const presetStandard = screen.getByTestId('threshold-preset-standard');
    const presetHigh = screen.getByTestId('threshold-preset-high');

    expect(presetStandard).toHaveAttribute('aria-pressed', 'true');
    expect(presetLow).toHaveAttribute('aria-pressed', 'false');
    expect(presetHigh).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(presetLow);
    expect(slider).toHaveValue('15');
    expect(screen.getByTestId('threshold-value')).toHaveTextContent('現在値: 15 / 100');
    expect(presetLow).toHaveAttribute('aria-pressed', 'true');
    expect(presetStandard).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(presetHigh);
    expect(slider).toHaveValue('60');
    expect(screen.getByTestId('threshold-value')).toHaveTextContent('現在値: 60 / 100');
    expect(presetHigh).toHaveAttribute('aria-pressed', 'true');

    fireEvent.change(slider, { target: { value: '42' } });
    expect(slider).toHaveValue('42');
    expect(screen.getByTestId('threshold-value')).toHaveTextContent('現在値: 42 / 100');
    expect(presetLow).toHaveAttribute('aria-pressed', 'false');
    expect(presetStandard).toHaveAttribute('aria-pressed', 'false');
    expect(presetHigh).toHaveAttribute('aria-pressed', 'false');

    // Auto-regeneration must NOT occur on threshold change
    expect(decodeSpy).not.toHaveBeenCalled();
  });

  it('0 件検出（empty）時の role="status" 案内表示と閾値を下げての再生成による completed 遷移が動作する', async () => {
    let urlSeq = 0;
    URL.createObjectURL = vi.fn(() => {
      urlSeq += 1;
      return `blob:re-gen-${urlSeq}`;
    });

    const audioIngestion: AudioIngestion = {
      validateFileList: () => ({
        ok: true,
        value: {
          sourceAudioId: 'src-1',
          originalFileName: 'soft-swing.wav',
          sanitizedBaseName: 'soft-swing',
          fileSizeBytes: 256,
          mimeType: 'audio/wav',
        },
      }),
      decodeOrGetCached: async () => ({
        ok: true,
        value: {
          decodedAudioId: 'dec-1',
          sourceAudioId: 'src-1',
          sampleRateHz: 8000,
          channelCount: 1,
          durationSeconds: 4.0,
          pcmChannels: [new Float32Array(32000)],
        },
      }),
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: vi.fn(async (_decoded, level) => ({
        ok: true as const,
        value:
          level <= 20
            ? [
                {
                  segmentId: 'seg-1',
                  peakTimestampSeconds: 1.5,
                  startSeconds: 0.5,
                  endSeconds: 3.5,
                  thresholdLevel: level,
                },
              ]
            : [],
      })),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: vi.fn(async () => ({
        ok: true as const,
        value: {
          trackId: 'trk-1',
          downloadFileName: 'soft-swing_shots.wav',
          durationSeconds: 3.0,
          segmentCount: 1,
          wavByteLength: 64,
          wavBlob: new Blob([new Uint8Array(64)], { type: 'audio/wav' }),
        },
      })),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {},
    });

    render(<WorkspaceView controller={controller} />);

    fireEvent.change(screen.getByTestId('file-input'), {
      target: { files: [createMockFile('soft-swing.wav', 256)] },
    });
    fireEvent.click(screen.getByTestId('generate-button'));

    const emptyNotice = await screen.findByTestId('empty-result-notice');
    expect(emptyNotice).toHaveAttribute('role', 'status');
    expect(emptyNotice).toHaveTextContent('ショットが見つかりませんでした');
    expect(screen.queryByTestId('result-audio-player')).not.toBeInTheDocument();
    expect(screen.queryByTestId('download-wav-link')).not.toBeInTheDocument();
    expect(screen.getByTestId('generate-button')).toHaveTextContent('この閾値で再生成');

    // Lower threshold via preset and regenerate
    fireEvent.click(screen.getByTestId('threshold-preset-low'));
    fireEvent.click(screen.getByTestId('generate-button'));

    const player = await screen.findByTestId('result-audio-player');
    expect(player).toHaveAttribute('src', 'blob:re-gen-1');
    expect(screen.getByTestId('download-wav-link')).toHaveAttribute(
      'download',
      'soft-swing_shots.wav'
    );
  });

  it('別ファイル差し替え時に結果クリア・ボタンラベル初期化・閾値維持・ObjectURL 解放を行う', async () => {
    render(<WorkspaceView />);

    const fileInput = screen.getByTestId('file-input');
    fireEvent.change(fileInput, {
      target: { files: [createMockFile('first.m4a', 1024, 'audio/mp4')] },
    });

    // Change threshold to 60 before generating
    fireEvent.click(screen.getByTestId('threshold-preset-high'));
    fireEvent.click(screen.getByTestId('generate-button'));

    await screen.findByTestId('result-audio-player');
    expect(screen.getByTestId('generate-button')).toHaveTextContent('この閾値で再生成');

    // Replace with another valid file
    fireEvent.change(fileInput, {
      target: { files: [createMockFile('second.m4a', 1024, 'audio/mp4')] },
    });

    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:u1-e2e-track');
    expect(screen.queryByTestId('result-audio-player')).not.toBeInTheDocument();
    expect(screen.getByTestId('selected-file-name')).toHaveTextContent('second.m4a');
    expect(screen.getByTestId('generate-button')).toHaveTextContent('ショットトラックを作成');
    expect(screen.getByTestId('threshold-slider')).toHaveValue('60');
  });

  it('48 MiB 超過およびデコード失敗時に前回結果をクリアしてスライダー・ボタンを無効化し、有効ファイル再選択で復帰する', async () => {
    render(<WorkspaceView />);

    const fileInput = screen.getByTestId('file-input');
    fireEvent.change(fileInput, {
      target: { files: [createMockFile('valid.wav', 512)] },
    });
    fireEvent.click(screen.getByTestId('generate-button'));
    await screen.findByTestId('result-audio-player');

    // Oversized file (> 48 MiB) clears previous result and disables controls
    fireEvent.change(fileInput, {
      target: { files: [createMockFile('huge.wav', MAX_FILE_SIZE_BYTES + 1)] },
    });
    expect(screen.getByTestId('error-alert')).toHaveAttribute('role', 'alert');
    expect(screen.queryByTestId('result-audio-player')).not.toBeInTheDocument();
    expect(screen.getByTestId('threshold-slider')).toBeDisabled();
    expect(screen.getByTestId('generate-button')).toBeDisabled();

    // Recover with valid file, then simulate decodeAudioData failure
    decodeAudioDataSpy.mockRejectedValueOnce(new Error('corrupt audio'));

    fireEvent.change(fileInput, {
      target: { files: [createMockFile('corrupt.m4a', 512, 'audio/mp4')] },
    });
    expect(screen.getByTestId('threshold-slider')).toBeEnabled();
    expect(screen.getByTestId('generate-button')).toBeEnabled();

    fireEvent.click(screen.getByTestId('generate-button'));
    const decodeAlert = await screen.findByTestId('error-alert');
    expect(decodeAlert).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('threshold-slider')).toBeDisabled();
    expect(screen.getByTestId('generate-button')).toBeDisabled();

    // Recover again by selecting another valid file
    fireEvent.change(fileInput, {
      target: { files: [createMockFile('recovered.wav', 512)] },
    });
    expect(screen.queryByTestId('error-alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('threshold-slider')).toBeEnabled();
    expect(screen.getByTestId('generate-button')).toBeEnabled();
  });

  it('window の beforeunload イベントで ObjectURL が解放される', async () => {
    render(<WorkspaceView />);

    fireEvent.change(screen.getByTestId('file-input'), {
      target: { files: [createMockFile('unload-check.wav', 512)] },
    });
    fireEvent.click(screen.getByTestId('generate-button'));
    await screen.findByTestId('result-audio-player');

    window.dispatchEvent(new Event('beforeunload'));
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:u1-e2e-track');
  });
});
