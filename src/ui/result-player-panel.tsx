import type { ShotTrack } from '../types/audio';

export interface ResultPlayerPanelProps {
  uiState: 'completed' | 'empty';
  shotTrack: ShotTrack | null;
  playbackObjectUrl: string | null;
}

export function ResultPlayerPanel({
  uiState,
  shotTrack,
  playbackObjectUrl,
}: ResultPlayerPanelProps) {
  if (uiState === 'empty') {
    return (
      <section
        className="workspace-card empty-card"
        aria-labelledby="section-result-title"
        data-testid="result-player-panel"
      >
        <h2 id="section-result-title" className="card-title">
          3. 生成結果
        </h2>
        <div className="empty-notice" role="status" data-testid="empty-result-notice">
          ショットが見つかりませんでした。音量閾値を左（低い方向）へ下げて、もう一度お試しください。
        </div>
      </section>
    );
  }

  if (shotTrack === null || playbackObjectUrl === null || !playbackObjectUrl.startsWith('blob:')) {
    return null;
  }

  return (
    <section
      className="workspace-card result-card"
      aria-labelledby="section-result-title"
      data-testid="result-player-panel"
    >
      <h2 id="section-result-title" className="card-title">
        3. 生成結果の再生・ダウンロード
      </h2>
      <p className="result-summary" role="status" data-testid="result-summary">
        {shotTrack.segmentCount} 件のショットを検出し、ショットトラック（
        {shotTrack.downloadFileName}）を生成しました。
      </p>
      <audio
        controls
        src={playbackObjectUrl}
        className="audio-player"
        data-testid="result-audio-player"
      />
      <div className="download-row">
        <a
          href={playbackObjectUrl}
          download={shotTrack.downloadFileName}
          className="download-link-button"
          data-testid="download-wav-link"
        >
          WAV をダウンロード
        </a>
      </div>
    </section>
  );
}
