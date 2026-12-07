import type { UiState } from '../types/workspace';

export interface GenerateActionButtonProps {
  uiState: UiState;
  hasGeneratedOnce: boolean;
  disabled: boolean;
  onClick: () => void;
}

export function GenerateActionButton({
  uiState,
  hasGeneratedOnce,
  disabled,
  onClick,
}: GenerateActionButtonProps) {
  const isProcessing = uiState === 'processing';
  const label = isProcessing
    ? '処理中…'
    : hasGeneratedOnce
      ? 'この閾値で再生成'
      : 'ショットトラックを作成';

  return (
    <button
      type="button"
      className="primary-button"
      disabled={disabled}
      aria-busy={isProcessing ? 'true' : 'false'}
      onClick={onClick}
      data-testid="generate-button"
    >
      {label}
    </button>
  );
}
