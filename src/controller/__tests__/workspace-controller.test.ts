import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceController, UNEXPECTED_ERROR_MESSAGE } from '../workspace-controller';
import {
  DEFAULT_THRESHOLD_LEVEL,
  FALLBACK_BASENAME,
  type AudioIngestion,
  type DecodedAudio,
  type Result,
  type ShotDetector,
  type ShotSegment,
  type ShotTrack,
  type SourceAudio,
  type TrackAssembler,
} from '../../types/audio';

function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

function createSampleFile(name = 'practice.m4a'): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type: 'audio/mp4' });
}

function createSampleSource(name = 'practice.m4a', id = 'src-1'): SourceAudio {
  return {
    sourceAudioId: id,
    originalFileName: name,
    sanitizedBaseName: FALLBACK_BASENAME,
    fileSizeBytes: 3,
    mimeType: 'audio/mp4',
  };
}

function createSampleDecoded(sourceId = 'src-1'): DecodedAudio {
  return {
    decodedAudioId: 'dec-1',
    sourceAudioId: sourceId,
    sampleRateHz: 44100,
    channelCount: 1,
    durationSeconds: 5.0,
    pcmChannels: [new Float32Array(44100 * 5)],
  };
}

function createSampleSegment(): ShotSegment {
  return {
    segmentId: 'seg-1',
    peakTimestampSeconds: 2.0,
    startSeconds: 1.0,
    endSeconds: 4.0,
    thresholdLevel: DEFAULT_THRESHOLD_LEVEL,
  };
}

function createSampleTrack(id = 'trk-1'): ShotTrack {
  return {
    trackId: id,
    downloadFileName: 'shot-track_shots.wav',
    durationSeconds: 3.0,
    segmentCount: 1,
    wavByteLength: 44 + 44100 * 3 * 2,
    wavBlob: new Blob([new Uint8Array(64)], { type: 'audio/wav' }),
  };
}

describe('WorkspaceController', () => {
  const originalAudioContext = globalThis.AudioContext;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  let urlCounter = 0;
  let createObjectUrlSpy: ReturnType<typeof vi.fn>;
  let revokeObjectUrlSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    urlCounter = 0;
    globalThis.AudioContext = vi.fn() as unknown as typeof AudioContext;
    createObjectUrlSpy = vi.fn(() => {
      urlCounter += 1;
      return `blob:mock-${urlCounter}`;
    });
    revokeObjectUrlSpy = vi.fn();
    URL.createObjectURL = createObjectUrlSpy;
    URL.revokeObjectURL = revokeObjectUrlSpy;
  });

  afterEach(() => {
    if (originalAudioContext === undefined) {
      Reflect.deleteProperty(globalThis, 'AudioContext');
    } else {
      globalThis.AudioContext = originalAudioContext;
    }
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it('初期状態が idle であり非対応ブラウザを AudioContext 未定義で安全に検知する', () => {
    const supported = createWorkspaceController();
    const session = supported.getSession();
    expect(session.uiState).toBe('idle');
    expect(session.thresholdLevel).toBe(DEFAULT_THRESHOLD_LEVEL);
    expect(session.hasGeneratedOnce).toBe(false);
    expect(session.isBrowserSupported).toBe(true);

    Reflect.deleteProperty(globalThis, 'AudioContext');
    const unsupported = createWorkspaceController();
    expect(unsupported.getSession().isBrowserSupported).toBe(false);
    unsupported.onFilesSelected([createSampleFile()]);
    expect(unsupported.getSession().uiState).toBe('idle');
  });

  it('正常系で idle -> ready -> processing -> completed へ遷移し hasGeneratedOnce を true にする', async () => {
    const audioIngestion: AudioIngestion = {
      validateFileList: vi.fn(() => ok(createSampleSource())),
      decodeOrGetCached: vi.fn(async () => ok(createSampleDecoded())),
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: vi.fn(async () => ok([createSampleSegment()])),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: vi.fn(async () => ok(createSampleTrack())),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {},
    });

    const states: string[] = [];
    controller.subscribe((s) => states.push(s.uiState));

    controller.onFilesSelected([createSampleFile()]);
    expect(controller.getSession().uiState).toBe('ready');

    await controller.onGenerateRequested();

    expect(states).toEqual(['ready', 'processing', 'completed']);
    const finalSession = controller.getSession();
    expect(finalSession.hasGeneratedOnce).toBe(true);
    expect(finalSession.playbackObjectUrl).toBe('blob:mock-1');
    expect(finalSession.shotTrack?.segmentCount).toBe(1);
  });

  it('ファイル選択キャンセル時と processing 中のファイル選択・閾値変更を無視して現行状態を維持する', async () => {
    let releaseDecode!: () => void;
    const decodeDeferred = new Promise<void>((resolve) => {
      releaseDecode = resolve;
    });

    const audioIngestion: AudioIngestion = {
      validateFileList: vi.fn(() => ok(createSampleSource())),
      decodeOrGetCached: vi.fn(async () => {
        await decodeDeferred;
        return ok(createSampleDecoded());
      }),
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: vi.fn(async () => ok([createSampleSegment()])),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: vi.fn(async () => ok(createSampleTrack())),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {},
    });

    controller.onFilesSelected([createSampleFile('first.m4a')]);
    // Cancel selection (empty list) keeps ready state
    controller.onFilesSelected([]);
    expect(controller.getSession().uiState).toBe('ready');
    expect(revokeObjectUrlSpy).not.toHaveBeenCalled();

    const genPromise = controller.onGenerateRequested();
    expect(controller.getSession().uiState).toBe('processing');

    // Inputs during processing must be ignored
    controller.onFilesSelected([createSampleFile('second.m4a')]);
    controller.onThresholdChange(80);
    expect(controller.getSession().thresholdLevel).toBe(DEFAULT_THRESHOLD_LEVEL);
    expect(audioIngestion.validateFileList).toHaveBeenCalledTimes(1);

    releaseDecode();
    await genPromise;
    expect(controller.getSession().uiState).toBe('completed');
  });

  it('生成開始時に 100ms 以内で processing へ遷移し二重実行を防止する', async () => {
    const audioIngestion: AudioIngestion = {
      validateFileList: vi.fn(() => ok(createSampleSource())),
      decodeOrGetCached: vi.fn(async () => ok(createSampleDecoded())),
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: vi.fn(async () => ok([createSampleSegment()])),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: vi.fn(async () => ok(createSampleTrack())),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
    });

    controller.onFilesSelected([createSampleFile()]);

    const startedAt = performance.now();
    const p1 = controller.onGenerateRequested();
    const elapsedToProcessingMs = performance.now() - startedAt;
    const p2 = controller.onGenerateRequested();

    expect(controller.getSession().uiState).toBe('processing');
    expect(elapsedToProcessingMs).toBeLessThan(100);

    await Promise.all([p1, p2]);
    expect(audioIngestion.decodeOrGetCached).toHaveBeenCalledTimes(1);
    expect(shotDetector.detectShots).toHaveBeenCalledTimes(1);
    expect(trackAssembler.assembleTrack).toHaveBeenCalledTimes(1);
  });

  it('ショット 0 件のとき empty へ遷移し hasGeneratedOnce を true にする', async () => {
    const audioIngestion: AudioIngestion = {
      validateFileList: vi.fn(() => ok(createSampleSource())),
      decodeOrGetCached: vi.fn(async () => ok(createSampleDecoded())),
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: vi.fn(async () => ok<ShotSegment[]>([])),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: vi.fn(),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {},
    });

    controller.onFilesSelected([createSampleFile()]);
    await controller.onGenerateRequested();

    expect(controller.getSession().uiState).toBe('empty');
    expect(controller.getSession().hasGeneratedOnce).toBe(true);
    expect(controller.getSession().shotTrack).toBeNull();
    expect(trackAssembler.assembleTrack).not.toHaveBeenCalled();
  });

  it('想定内エラーおよび予期せぬ例外時にロック解除・console.error・固定メッセージ表示を行う', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const decodeOrGetCached = vi
      .fn<AudioIngestion['decodeOrGetCached']>()
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'DECODE_FAILED', message: 'デコードに失敗しました。' },
      })
      .mockRejectedValueOnce(new Error('sensitive internal stack info'))
      .mockResolvedValueOnce({ ok: true, value: createSampleDecoded() });

    const audioIngestion: AudioIngestion = {
      validateFileList: vi.fn(() => ok(createSampleSource())),
      decodeOrGetCached,
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: vi.fn(async () => ok([createSampleSegment()])),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: vi.fn(async () => ok(createSampleTrack())),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {},
    });

    // 1. Expected Result error
    controller.onFilesSelected([createSampleFile('bad.m4a')]);
    await controller.onGenerateRequested();
    expect(controller.getSession().uiState).toBe('error');
    expect(controller.getSession().activeErrorCode).toBe('DECODE_FAILED');
    expect(controller.getSession().activeErrorMessage).toBe('デコードに失敗しました。');

    // 2. Unexpected thrown exception
    controller.onFilesSelected([createSampleFile('boom.m4a')]);
    await controller.onGenerateRequested();
    expect(controller.getSession().uiState).toBe('error');
    expect(controller.getSession().activeErrorCode).toBe('PROCESSING_FAILED');
    expect(controller.getSession().activeErrorMessage).toBe(UNEXPECTED_ERROR_MESSAGE);
    expect(controller.getSession().activeErrorMessage).not.toContain('sensitive internal');
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);

    // 3. Recovery after lock release
    controller.onFilesSelected([createSampleFile('recovered.m4a')]);
    await controller.onGenerateRequested();
    expect(controller.getSession().uiState).toBe('completed');
  });

  it('4 契機（新規生成前・ファイル差し替え・0件/エラー・onDispose）すべてで ObjectURL を解放する', async () => {
    let detectMode: 'found' | 'empty' = 'found';
    const audioIngestion: AudioIngestion = {
      validateFileList: vi.fn((files: readonly File[]) =>
        ok(createSampleSource(files[0].name, `src-${files[0].name}`))
      ),
      decodeOrGetCached: vi.fn(async () => ok(createSampleDecoded())),
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: vi.fn(async () => ok(detectMode === 'found' ? [createSampleSegment()] : [])),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: vi.fn(async () => ok(createSampleTrack())),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {},
    });

    // Generate #1 -> blob:mock-1
    controller.onFilesSelected([createSampleFile('a.m4a')]);
    await controller.onGenerateRequested();
    expect(controller.getSession().playbackObjectUrl).toBe('blob:mock-1');

    // Trigger 1: Re-generate before creating new ObjectURL -> revokes blob:mock-1, creates blob:mock-2
    await controller.onGenerateRequested();
    expect(revokeObjectUrlSpy).toHaveBeenNthCalledWith(1, 'blob:mock-1');
    expect(controller.getSession().playbackObjectUrl).toBe('blob:mock-2');

    // Trigger 2: Empty/error transition -> revokes blob:mock-2
    detectMode = 'empty';
    await controller.onGenerateRequested();
    expect(revokeObjectUrlSpy).toHaveBeenNthCalledWith(2, 'blob:mock-2');
    expect(controller.getSession().playbackObjectUrl).toBeNull();

    // Generate #3 -> blob:mock-3
    detectMode = 'found';
    await controller.onGenerateRequested();
    expect(controller.getSession().playbackObjectUrl).toBe('blob:mock-3');

    // Trigger 3: Replace file -> revokes blob:mock-3
    controller.onFilesSelected([createSampleFile('b.m4a')]);
    expect(revokeObjectUrlSpy).toHaveBeenNthCalledWith(3, 'blob:mock-3');
    expect(controller.getSession().hasGeneratedOnce).toBe(false);

    // Generate #4 -> blob:mock-4, then Trigger 4: onDispose -> revokes blob:mock-4
    await controller.onGenerateRequested();
    expect(controller.getSession().playbackObjectUrl).toBe('blob:mock-4');
    controller.onDispose();
    expect(revokeObjectUrlSpy).toHaveBeenNthCalledWith(4, 'blob:mock-4');
    expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(4);
  });

  it('非同期処理中に onDispose された場合 ObjectURL をリークさせず状態更新を停止する', async () => {
    let releaseAssemble!: () => void;
    const assembleDeferred = new Promise<void>((resolve) => {
      releaseAssemble = resolve;
    });

    const audioIngestion: AudioIngestion = {
      validateFileList: vi.fn(() => ok(createSampleSource())),
      decodeOrGetCached: vi.fn(async () => ok(createSampleDecoded())),
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: vi.fn(async () => ok([createSampleSegment()])),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: vi.fn(async () => {
        await assembleDeferred;
        return ok(createSampleTrack());
      }),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {},
    });

    const listener = vi.fn();
    controller.subscribe(listener);

    controller.onFilesSelected([createSampleFile()]);
    const genPromise = controller.onGenerateRequested();

    // Dispose mid-flight
    controller.onDispose();
    releaseAssemble();
    await genPromise;

    expect(createObjectUrlSpy).not.toHaveBeenCalled();
    expect(audioIngestion.clearCache).toHaveBeenCalled();
    expect(controller.getSession().playbackObjectUrl).toBeNull();
  });

  it('processing 遷移直後（yieldToPaint 前）に前回 playbackObjectUrl を即座に解放し shotTrack を null にする（Boundary 1）', async () => {
    let releaseYield!: () => void;
    let yieldCallCount = 0;
    const secondYieldDeferred = new Promise<void>((resolve) => {
      releaseYield = resolve;
    });

    const audioIngestion: AudioIngestion = {
      validateFileList: vi.fn(() => ok(createSampleSource())),
      decodeOrGetCached: vi.fn(async () => ok(createSampleDecoded())),
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: vi.fn(async () => ok([createSampleSegment()])),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: vi.fn(async () => ok(createSampleTrack())),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {
        yieldCallCount += 1;
        if (yieldCallCount === 2) {
          await secondYieldDeferred;
        }
      },
    });

    controller.onFilesSelected([createSampleFile('first.m4a')]);
    await controller.onGenerateRequested();
    expect(controller.getSession().playbackObjectUrl).toBe('blob:mock-1');
    expect(controller.getSession().shotTrack).not.toBeNull();

    // Start second generation and inspect state BEFORE yieldToPaint resolves
    const secondRun = controller.onGenerateRequested();
    expect(controller.getSession().uiState).toBe('processing');
    expect(controller.getSession().shotTrack).toBeNull();
    expect(controller.getSession().playbackObjectUrl).toBeNull();
    expect(revokeObjectUrlSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-1');

    releaseYield();
    await secondRun;
    expect(controller.getSession().uiState).toBe('completed');
    expect(controller.getSession().playbackObjectUrl).toBe('blob:mock-2');
  });

  it('処理中 onDispose 後に decodeOrGetCached が遅延解決した場合に clearCache を再呼び出しし状態更新・ObjectURL 生成を行わない（Boundary 5）', async () => {
    let releaseDecode!: () => void;
    const decodeDeferred = new Promise<void>((resolve) => {
      releaseDecode = resolve;
    });

    const audioIngestion: AudioIngestion = {
      validateFileList: vi.fn(() => ok(createSampleSource())),
      decodeOrGetCached: vi.fn(async () => {
        await decodeDeferred;
        return ok(createSampleDecoded());
      }),
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: vi.fn(async () => ok([createSampleSegment()])),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: vi.fn(async () => ok(createSampleTrack())),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {},
    });

    controller.onFilesSelected([createSampleFile('stale.m4a')]);
    const clearCallsBeforeDispose = vi.mocked(audioIngestion.clearCache).mock.calls.length;

    const genPromise = controller.onGenerateRequested();
    // Wait a microtask so decodeOrGetCached is awaited
    await Promise.resolve();

    const listener = vi.fn();
    controller.subscribe(listener);

    controller.onDispose();
    const clearCallsAfterDispose = vi.mocked(audioIngestion.clearCache).mock.calls.length;
    expect(clearCallsAfterDispose).toBe(clearCallsBeforeDispose + 1);

    releaseDecode();
    await genPromise;

    // clearCache must be called again after stale decodeOrGetCached resolves
    expect(vi.mocked(audioIngestion.clearCache).mock.calls.length).toBe(clearCallsAfterDispose + 1);
    expect(listener).not.toHaveBeenCalled();
    expect(shotDetector.detectShots).not.toHaveBeenCalled();
    expect(createObjectUrlSpy).not.toHaveBeenCalled();
  });

  it('DECODE_FAILED / ZERO_DURATION / 予期せぬ例外で sourceAudio=null, hasGeneratedOnce=false へリセットされ別ファイルで ready 復帰できる', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const decodeOrGetCached = vi
      .fn<AudioIngestion['decodeOrGetCached']>()
      .mockResolvedValueOnce({ ok: true, value: createSampleDecoded() })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'DECODE_FAILED', message: 'デコード失敗' },
      })
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'ZERO_DURATION', message: '音声の長さが 0 秒です。' },
      })
      .mockRejectedValueOnce(new Error('unexpected crash'));

    const audioIngestion: AudioIngestion = {
      validateFileList: vi.fn((files: readonly File[]) => ok(createSampleSource(files[0].name))),
      decodeOrGetCached,
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: vi.fn(async () => ok([createSampleSegment()])),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: vi.fn(async () => ok(createSampleTrack())),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {},
    });

    // Establish completed state first (hasGeneratedOnce = true)
    controller.onFilesSelected([createSampleFile('ok.wav')]);
    await controller.onGenerateRequested();
    expect(controller.getSession().hasGeneratedOnce).toBe(true);
    expect(controller.getSession().sourceAudio).not.toBeNull();

    // 1. DECODE_FAILED resets sourceAudio & hasGeneratedOnce
    await controller.onGenerateRequested();
    expect(controller.getSession().uiState).toBe('error');
    expect(controller.getSession().activeErrorCode).toBe('DECODE_FAILED');
    expect(controller.getSession().sourceAudio).toBeNull();
    expect(controller.getSession().hasGeneratedOnce).toBe(false);
    // Cannot generate while in error state
    await controller.onGenerateRequested();
    expect(decodeOrGetCached).toHaveBeenCalledTimes(2);

    // 2. ZERO_DURATION resets sourceAudio & hasGeneratedOnce
    controller.onFilesSelected([createSampleFile('zero.wav')]);
    expect(controller.getSession().uiState).toBe('ready');
    await controller.onGenerateRequested();
    expect(controller.getSession().uiState).toBe('error');
    expect(controller.getSession().activeErrorCode).toBe('ZERO_DURATION');
    expect(controller.getSession().sourceAudio).toBeNull();
    expect(controller.getSession().hasGeneratedOnce).toBe(false);

    // 3. Unexpected exception resets sourceAudio & hasGeneratedOnce and releases lock
    controller.onFilesSelected([createSampleFile('crash.wav')]);
    await controller.onGenerateRequested();
    expect(controller.getSession().uiState).toBe('error');
    expect(controller.getSession().activeErrorCode).toBe('PROCESSING_FAILED');
    expect(controller.getSession().sourceAudio).toBeNull();
    expect(controller.getSession().hasGeneratedOnce).toBe(false);
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);

    // 4. Selecting another valid file recovers to ready
    controller.onFilesSelected([createSampleFile('recovered.wav')]);
    expect(controller.getSession().uiState).toBe('ready');
    expect(controller.getSession().sourceAudio?.originalFileName).toBe('recovered.wav');
  });

  it('0 件検出（empty）時に hasGeneratedOnce=true・前回 ObjectURL 解放となり、閾値変更後に再生成できる', async () => {
    const audioIngestion: AudioIngestion = {
      validateFileList: vi.fn(() => ok(createSampleSource())),
      decodeOrGetCached: vi.fn(async () => ok(createSampleDecoded())),
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: vi.fn(async (_decoded, level) => ok(level <= 20 ? [createSampleSegment()] : [])),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: vi.fn(async () => ok(createSampleTrack())),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {},
    });

    controller.onFilesSelected([createSampleFile('quiet.wav')]);
    controller.onThresholdChange(15);
    await controller.onGenerateRequested();
    expect(controller.getSession().uiState).toBe('completed');
    expect(controller.getSession().playbackObjectUrl).toBe('blob:mock-1');

    // Raise threshold -> 0 shots -> empty & previous URL revoked
    controller.onThresholdChange(80);
    await controller.onGenerateRequested();
    expect(controller.getSession().uiState).toBe('empty');
    expect(controller.getSession().hasGeneratedOnce).toBe(true);
    expect(controller.getSession().playbackObjectUrl).toBeNull();
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-1');

    // Lower threshold -> re-generate -> completed
    controller.onThresholdChange(15);
    await controller.onGenerateRequested();
    expect(controller.getSession().uiState).toBe('completed');
    expect(controller.getSession().playbackObjectUrl).toBe('blob:mock-2');
  });

  it('5 回以上の連続再生成およびファイル差し替えで未解放 ObjectURL 数が常に 1 以下、onDispose 後に 0 となる', async () => {
    const audioIngestion: AudioIngestion = {
      validateFileList: vi.fn((files: readonly File[]) =>
        ok(createSampleSource(files[0].name, `src-${files[0].name}`))
      ),
      decodeOrGetCached: vi.fn(async () => ok(createSampleDecoded())),
      clearCache: vi.fn(),
    };
    const shotDetector: ShotDetector = {
      detectShots: vi.fn(async () => ok([createSampleSegment()])),
    };
    const trackAssembler: TrackAssembler = {
      assembleTrack: vi.fn(async () => ok(createSampleTrack())),
    };

    const controller = createWorkspaceController({
      audioIngestion,
      shotDetector,
      trackAssembler,
      yieldToPaint: async () => {},
    });

    const activeUrls = new Set<string>();
    URL.createObjectURL = vi.fn(() => {
      urlCounter += 1;
      const url = `blob:tracked-${urlCounter}`;
      activeUrls.add(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      activeUrls.delete(url);
    });

    controller.onFilesSelected([createSampleFile('session-1.wav')]);
    for (const level of [15, 25, 30, 45, 60]) {
      controller.onThresholdChange(level);
      await controller.onGenerateRequested();
      expect(activeUrls.size).toBeLessThanOrEqual(1);
    }

    // Replace file -> threshold preserved, active URLs becomes 0
    controller.onFilesSelected([createSampleFile('session-2.wav')]);
    expect(controller.getSession().thresholdLevel).toBe(60);
    expect(activeUrls.size).toBe(0);

    await controller.onGenerateRequested();
    expect(activeUrls.size).toBe(1);

    controller.onDispose();
    expect(activeUrls.size).toBe(0);
  });
});
