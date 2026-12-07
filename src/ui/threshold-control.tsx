import type { ChangeEvent } from 'react';

export interface ThresholdControlProps {
  value: number;
  disabled: boolean;
  onChange: (level: number) => void;
}

interface ThresholdPreset {
  id: 'low' | 'standard' | 'high';
  label: string;
  value: number;
}

const THRESHOLD_PRESETS: readonly ThresholdPreset[] = [
  { id: 'low', label: '低（15）', value: 15 },
  { id: 'standard', label: '標準（30）', value: 30 },
  { id: 'high', label: '高（60）', value: 60 },
];

export function ThresholdControl({ value, disabled, onChange }: ThresholdControlProps) {
  const handleSliderChange = (event: ChangeEvent<HTMLInputElement>): void => {
    onChange(Number(event.target.value));
  };

  return (
    <div className="threshold-control">
      <div className="threshold-header">
        <label htmlFor="threshold-slider" className="field-label">
          音量閾値
        </label>
        <span className="threshold-value" data-testid="threshold-value">
          現在値: {value} / 100
        </span>
      </div>

      <input
        id="threshold-slider"
        type="range"
        min={1}
        max={100}
        step={1}
        value={value}
        disabled={disabled}
        aria-valuemin={1}
        aria-valuemax={100}
        aria-valuenow={value}
        aria-valuetext={`${value} / 100`}
        onChange={handleSliderChange}
        className="threshold-slider"
        data-testid="threshold-slider"
      />

      <div className="threshold-scale-labels">
        <span>低い（小さい音も拾う）</span>
        <span>高い（大きい音のみ）</span>
      </div>

      <div
        className="preset-group"
        role="group"
        aria-label="音量閾値プリセット"
        data-testid="threshold-preset-group"
      >
        {THRESHOLD_PRESETS.map((preset) => {
          const isActive = value === preset.value;
          const buttonClassName = ['preset-button', isActive ? 'is-preset-active' : '']
            .filter(Boolean)
            .join(' ');
          return (
            <button
              key={preset.id}
              type="button"
              disabled={disabled}
              aria-pressed={isActive}
              className={buttonClassName}
              onClick={() => onChange(preset.value)}
              data-testid={`threshold-preset-${preset.id}`}
            >
              {preset.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
