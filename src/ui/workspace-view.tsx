import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  createWorkspaceController,
  type WorkspaceController,
} from '../controller/workspace-controller';
import type { WorkspaceSession } from '../types/workspace';
import { AudioDropzone } from './audio-dropzone';
import { GenerateActionButton } from './generate-action-button';
import { PrivacyFooter } from './privacy-footer';
import { ResultPlayerPanel } from './result-player-panel';
import { ThresholdControl } from './threshold-control';

export interface WorkspaceViewProps {
  controller?: WorkspaceController;
}

function getStatusMessage(session: WorkspaceSession): string {
  switch (session.uiState) {
    case 'idle':
      return '音声ファイル（M4A / WAV / MP3、48 MiB 以下）を選択してください。';
    case 'ready':
      return '準備完了しました。「ショットトラックを作成」を押して処理を開始してください。';
    case 'processing':
      return 'ショット音を検出してトラックを生成しています…';
    case 'completed':
      return `${session.shotTrack?.segmentCount ?? 0} 件のショットを検出し、ショットトラックを生成しました。`;
    case 'empty':
      return '設定された閾値以上のショット音は検出されませんでした。音量閾値を下げて再度お試しください。';
    case 'error':
      return 'エラーが発生しました。内容を確認し、別の音声ファイルを選択してください。';
  }
}

export function WorkspaceView({ controller: providedController }: WorkspaceViewProps) {
  const [controller] = useState<WorkspaceController>(
    () => providedController ?? createWorkspaceController()
  );

  const session = useSyncExternalStore(controller.subscribe, controller.getSession);

  useEffect(() => {
    controller.reactivate();
    const handleBeforeUnload = (): void => {
      controller.onDispose();
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      controller.onDispose();
    };
  }, [controller]);

  const isProcessing = session.uiState === 'processing';
  const isDropzoneDisabled = !session.isBrowserSupported || isProcessing;
  const isThresholdDisabled =
    !session.isBrowserSupported ||
    session.uiState === 'idle' ||
    isProcessing ||
    session.uiState === 'error';
  const isGenerateDisabled =
    !session.isBrowserSupported ||
    isProcessing ||
    session.sourceAudio === null ||
    (session.uiState !== 'ready' && session.uiState !== 'completed' && session.uiState !== 'empty');

  const handleGenerateClick = (): void => {
    void controller.onGenerateRequested();
  };

  return (
    <div className="workspace-shell">
      <header className="workspace-header">
        <h1>Golf ASMR ショットトラック生成</h1>
        <p className="workspace-subtitle">
          ゴルフ練習動画・録音からショット音だけを自動抽出し、1 本の WAV トラックに結合します。
        </p>
      </header>

      <main className="workspace-main">
        {!session.isBrowserSupported && (
          <section className="notice-banner" role="alert" data-testid="browser-unsupported-notice">
            お使いのブラウザは Web Audio API に対応していないため利用できません。PC 版 Google Chrome
            の最新版をご利用ください。
          </section>
        )}

        <AudioDropzone
          selectedFileName={session.sourceAudio?.originalFileName ?? null}
          errorMessage={session.uiState === 'error' ? session.activeErrorMessage : null}
          disabled={isDropzoneDisabled}
          onFilesSelected={controller.onFilesSelected}
        />

        <section className="workspace-card" aria-labelledby="section-controls-title">
          <h2 id="section-controls-title" className="card-title">
            2. 音量閾値の調整と生成
          </h2>

          <ThresholdControl
            value={session.thresholdLevel}
            disabled={isThresholdDisabled}
            onChange={controller.onThresholdChange}
          />

          <div className="action-row">
            <GenerateActionButton
              uiState={session.uiState}
              hasGeneratedOnce={session.hasGeneratedOnce}
              disabled={isGenerateDisabled}
              onClick={handleGenerateClick}
            />
          </div>

          <p className="status-message" aria-live="polite" data-testid="status-message">
            {getStatusMessage(session)}
          </p>
        </section>

        {(session.uiState === 'completed' || session.uiState === 'empty') && (
          <ResultPlayerPanel
            uiState={session.uiState}
            shotTrack={session.shotTrack}
            playbackObjectUrl={session.playbackObjectUrl}
          />
        )}
      </main>

      <PrivacyFooter />
    </div>
  );
}
