import { detectShotsCore } from './shot-detection-core';
import { assembleTrackCore } from './track-assembly-core';
import type { WorkerRequest, WorkerResponse } from './worker-protocol';

interface DedicatedWorkerScopeLike {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(message: WorkerResponse, transfer: Transferable[]): void;
}

const workerScope = self as unknown as DedicatedWorkerScopeLike;

workerScope.onmessage = (event: MessageEvent<WorkerRequest>): void => {
  const req = event.data;
  const channels = req.channels;

  try {
    const pcmChannels = channels.map((buffer) => new Float32Array(buffer));

    if (req.kind === 'detect') {
      const result = detectShotsCore({
        pcmChannels,
        sampleRateHz: req.sampleRateHz,
        channelCount: req.channelCount,
        durationSeconds: req.durationSeconds,
        thresholdLevel: req.thresholdLevel,
        preShotSeconds: req.preShotSeconds,
        postShotSeconds: req.postShotSeconds,
      });

      if (result.ok) {
        workerScope.postMessage(
          {
            ok: true,
            kind: 'detect',
            segments: result.value,
            channels,
          },
          channels
        );
      } else {
        workerScope.postMessage(
          {
            ok: false,
            error: result.error,
            channels,
          },
          channels
        );
      }
      return;
    }

    const result = assembleTrackCore({
      pcmChannels,
      sampleRateHz: req.sampleRateHz,
      channelCount: req.channelCount,
      durationSeconds: req.durationSeconds,
      segments: req.segments,
      sanitizedBaseName: req.sanitizedBaseName,
      gapSilenceSeconds: req.gapSilenceSeconds,
      fadeDurationMs: req.fadeDurationMs,
    });

    if (result.ok) {
      workerScope.postMessage(
        {
          ok: true,
          kind: 'assemble',
          wavBuffer: result.value.wavBuffer,
          downloadFileName: result.value.downloadFileName,
          durationSeconds: result.value.durationSeconds,
          segmentCount: result.value.segmentCount,
          channels,
        },
        [result.value.wavBuffer, ...channels]
      );
    } else {
      workerScope.postMessage(
        {
          ok: false,
          error: result.error,
          channels,
        },
        channels
      );
    }
  } catch (cause) {
    workerScope.postMessage(
      {
        ok: false,
        error: {
          code: 'PROCESSING_FAILED',
          message: '音声処理中に予期せぬエラーが発生しました。',
          cause: cause instanceof Error ? cause.message : String(cause),
        },
        channels,
      },
      channels
    );
  }
};
