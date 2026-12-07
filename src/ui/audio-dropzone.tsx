import { useState, type ChangeEvent, type DragEvent } from 'react';

export interface AudioDropzoneProps {
  selectedFileName: string | null;
  errorMessage: string | null;
  disabled: boolean;
  onFilesSelected: (files: FileList | File[]) => void;
}

export function AudioDropzone({
  selectedFileName,
  errorMessage,
  disabled,
  onFilesSelected,
}: AudioDropzoneProps) {
  const [isDragActive, setIsDragActive] = useState(false);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>): void => {
    if (event.target.files) {
      onFilesSelected(event.target.files);
    }
    event.target.value = '';
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    if (!disabled) {
      setIsDragActive(true);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    if (!disabled) {
      setIsDragActive(true);
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    const related = event.relatedTarget as Node | null;
    if (!event.currentTarget.contains(related)) {
      setIsDragActive(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setIsDragActive(false);
    if (disabled) {
      return;
    }
    const droppedFiles = event.dataTransfer?.files;
    if (droppedFiles && droppedFiles.length > 0) {
      onFilesSelected(droppedFiles);
    }
  };

  const showDragActive = !disabled && isDragActive;
  const dropzoneClassName = [
    'audio-dropzone',
    showDragActive ? 'is-drag-active' : '',
    disabled ? 'is-disabled' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <section className="workspace-card" aria-labelledby="section-audio-title">
      <h2 id="section-audio-title" className="card-title">
        1. 音声ファイルを選択
      </h2>

      <div
        className={dropzoneClassName}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        data-testid="audio-dropzone"
      >
        <p className="dropzone-hint">
          音声ファイルをここにドラッグ＆ドロップ、またはファイルを選択してください
        </p>
        <p className="dropzone-formats">対応形式: M4A / WAV / MP3（48 MiB 以下・1 ファイルのみ）</p>

        <div className="field-group">
          <label htmlFor="audio-file-input" className="field-label">
            音声ファイルを選択
          </label>
          <input
            id="audio-file-input"
            type="file"
            accept="audio/*,.m4a,.wav,.mp3"
            disabled={disabled}
            onChange={handleFileChange}
            className="file-input"
            data-testid="file-input"
          />
        </div>
      </div>

      {selectedFileName !== null && (
        <p className="selected-file" data-testid="selected-file-name">
          選択中ファイル: <span className="selected-file-value">{selectedFileName}</span>
        </p>
      )}

      {errorMessage !== null && (
        <div className="error-alert" role="alert" data-testid="error-alert">
          {errorMessage}
        </div>
      )}
    </section>
  );
}
