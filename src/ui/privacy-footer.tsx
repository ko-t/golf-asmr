export function PrivacyFooter() {
  return (
    <footer className="privacy-footer" data-testid="privacy-footer">
      <p className="privacy-statement">
        音声データはブラウザ内のみで処理され、外部サーバには一切送信されません。
      </p>
      <ol className="usage-steps" aria-label="使い方ガイド">
        <li>1. 音声を選ぶ</li>
        <li>2. 閾値を調整</li>
        <li>3. トラックを作成</li>
        <li>4. 再生・WAV 保存</li>
      </ol>
    </footer>
  );
}
