import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

const LOCAL_ORIGIN = 'http://127.0.0.1:4173';

/**
 * Generates a deterministic 16-bit PCM RIFF/WAVE Buffer containing synthetic golf-shot pulses.
 */
function buildSyntheticWavBuffer(
  durationSeconds: number,
  sampleRateHz: number,
  pulseCentersSeconds: number[]
): Buffer {
  const channelCount = 1;
  const frameCount = Math.round(durationSeconds * sampleRateHz);
  const dataByteLength = frameCount * channelCount * 2;
  const buffer = Buffer.alloc(44 + dataByteLength);

  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataByteLength, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channelCount, 22);
  buffer.writeUInt32LE(sampleRateHz, 24);
  buffer.writeUInt32LE(sampleRateHz * channelCount * 2, 28);
  buffer.writeUInt16LE(channelCount * 2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataByteLength, 40);

  const samples = new Int16Array(frameCount);
  for (const centerSec of pulseCentersSeconds) {
    const start = Math.max(0, Math.round((centerSec - 0.015) * sampleRateHz));
    const end = Math.min(frameCount, Math.round((centerSec + 0.015) * sampleRateHz));
    for (let i = start; i < end; i += 1) {
      samples[i] = Math.round(0.65 * 0x7fff);
    }
  }

  for (let i = 0; i < frameCount; i += 1) {
    buffer.writeInt16LE(samples[i], 44 + i * 2);
  }

  return buffer;
}

test.describe('Real Module Web Worker E2E (U2)', () => {
  test('実アプリへ合成 WAV を投入し実 Module Worker でショット検出・WAV 生成・サニタイズ済みダウンロード名を検証する', async ({
    page,
  }) => {
    const externalRequests: string[] = [];
    page.on('request', (req) => {
      const url = req.url();
      if (!url.startsWith(LOCAL_ORIGIN) && !url.startsWith('blob:') && !url.startsWith('data:')) {
        externalRequests.push(url);
      }
    });

    await page.goto('./');

    const wavBuffer = buildSyntheticWavBuffer(8.0, 22050, [1.5, 5.5]);
    const fileInput = page.getByTestId('file-input');
    await fileInput.setInputFiles({
      name: 'golf_range:2026?.wav',
      mimeType: 'audio/wav',
      buffer: wavBuffer,
    });

    await expect(page.getByTestId('selected-file-name')).toContainText('golf_range:2026?.wav');

    const generateButton = page.getByTestId('generate-button');
    await generateButton.click();

    await expect(page.getByTestId('status-message')).toContainText('2 件のショットを検出し', {
      timeout: 15_000,
    });

    const audioPlayer = page.getByTestId('result-audio-player');
    await expect(audioPlayer).toBeVisible();
    const blobSrc = await audioPlayer.getAttribute('src');
    expect(blobSrc).toMatch(/^blob:/);

    const downloadLink = page.getByTestId('download-wav-link');
    await expect(downloadLink).toHaveAttribute('download', 'golf_range_2026__shots.wav');

    // Verify the downloaded WAV binary contains a valid RIFF/WAVE header without violating connect-src 'none'
    const [download] = await Promise.all([page.waitForEvent('download'), downloadLink.click()]);
    const downloadedPath = await download.path();
    expect(downloadedPath).toBeTruthy();
    const bytes = readFileSync(downloadedPath!);
    expect(bytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(bytes.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(bytes.byteLength).toBeGreaterThan(44);
    expect(externalRequests).toEqual([]);
  });

  test('同一ファイルで閾値を変えながら実 Module Worker で 5 回連続再生成しても detach エラー・クラッシュなく完了し <sanitizedBaseName>_shots.wav を生成する', async ({
    page,
  }) => {
    const externalRequests: string[] = [];
    const pageErrors: string[] = [];
    page.on('request', (req) => {
      const url = req.url();
      if (!url.startsWith(LOCAL_ORIGIN) && !url.startsWith('blob:') && !url.startsWith('data:')) {
        externalRequests.push(url);
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    await page.goto('./');

    const wavBuffer = buildSyntheticWavBuffer(8.0, 22050, [1.5, 5.5]);
    await page.getByTestId('file-input').setInputFiles({
      name: 'range:session*2026.wav',
      mimeType: 'audio/wav',
      buffer: wavBuffer,
    });

    const slider = page.getByTestId('threshold-slider');
    const generateButton = page.getByTestId('generate-button');
    const downloadLink = page.getByTestId('download-wav-link');
    const thresholds = ['10', '20', '30', '40', '50'];

    for (const threshold of thresholds) {
      await slider.fill(threshold);
      await generateButton.click();
      await expect(page.getByTestId('status-message')).toContainText('2 件のショットを検出し', {
        timeout: 15_000,
      });
      await expect(downloadLink).toHaveAttribute('download', 'range_session_2026_shots.wav');
    }

    const [download] = await Promise.all([page.waitForEvent('download'), downloadLink.click()]);
    expect(download.suggestedFilename()).toBe('range_session_2026_shots.wav');
    const downloadedPath = await download.path();
    expect(downloadedPath).toBeTruthy();
    const bytes = readFileSync(downloadedPath!);
    expect(bytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(bytes.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(bytes.byteLength).toBeGreaterThan(44);
    expect(pageErrors).toEqual([]);
    expect(externalRequests).toEqual([]);
  });

  test('全 UI 操作（ファイル投入・再生成含む）を通じてオリジン外ネットワークリクエストが 0 件である', async ({
    page,
  }) => {
    const externalRequests: string[] = [];
    page.on('request', (req) => {
      const url = req.url();
      if (!url.startsWith(LOCAL_ORIGIN) && !url.startsWith('blob:') && !url.startsWith('data:')) {
        externalRequests.push(url);
      }
    });

    await page.goto('./');

    const wavBuffer = buildSyntheticWavBuffer(5.0, 22050, [2.0]);
    await page.getByTestId('file-input').setInputFiles({
      name: 'offline-check.wav',
      mimeType: 'audio/wav',
      buffer: wavBuffer,
    });

    const generateButton = page.getByTestId('generate-button');
    await generateButton.click();
    await expect(page.getByTestId('status-message')).toContainText('1 件のショットを検出し', {
      timeout: 15_000,
    });

    // Re-generate once via UI button
    await generateButton.click();
    await expect(page.getByTestId('status-message')).toContainText('1 件のショットを検出し', {
      timeout: 15_000,
    });

    expect(externalRequests).toEqual([]);
  });
});
