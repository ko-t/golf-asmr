import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

const LOCAL_ORIGIN = 'http://127.0.0.1:4173';

/**
 * Generates a deterministic 16-bit PCM RIFF/WAVE Buffer with configurable pulse amplitude.
 */
function buildSyntheticWavBuffer(
  durationSeconds: number,
  sampleRateHz: number,
  pulseCentersSeconds: number[],
  amplitude = 0.2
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
      samples[i] = Math.round(amplitude * 0x7fff);
    }
  }

  for (let i = 0; i < frameCount; i += 1) {
    buffer.writeInt16LE(samples[i], 44 + i * 2);
  }

  return buffer;
}

test.describe('Workspace UX & Production CSP E2E (U3)', () => {
  test('本番ビルド CSP 注入済み環境で全 UI フローが CSP 違反 0 件・pageerror 0 件・外部リクエスト 0 件で完了する', async ({
    page,
  }) => {
    const externalRequests: string[] = [];
    const pageErrors: string[] = [];
    const cspConsoleErrors: string[] = [];

    page.on('request', (req) => {
      const url = req.url();
      if (!url.startsWith(LOCAL_ORIGIN) && !url.startsWith('blob:') && !url.startsWith('data:')) {
        externalRequests.push(url);
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
        cspConsoleErrors.push(msg.text());
      }
    });

    await page.goto('./');

    // 1. Verify production CSP meta tag is injected
    const cspContent = await page
      .locator('meta[http-equiv="Content-Security-Policy"]')
      .getAttribute('content');
    expect(cspContent).toBeTruthy();
    expect(cspContent).toContain("connect-src 'none'");
    expect(cspContent).toContain("style-src 'self'");

    // 2. Initial idle state: footer visible, slider/presets/generate disabled
    await expect(page.getByTestId('privacy-footer')).toBeVisible();
    await expect(page.getByTestId('threshold-slider')).toBeDisabled();
    await expect(page.getByTestId('threshold-preset-low')).toBeDisabled();
    await expect(page.getByTestId('threshold-preset-standard')).toBeDisabled();
    await expect(page.getByTestId('threshold-preset-high')).toBeDisabled();
    await expect(page.getByTestId('generate-button')).toBeDisabled();

    // 3. Select a valid WAV file with moderate pulse amplitude (~0.08) and non-overlapping pulses
    const wavBuffer = buildSyntheticWavBuffer(8.0, 22050, [1.5, 5.5], 0.08);
    await page.getByTestId('file-input').setInputFiles({
      name: 'practice:day1.wav',
      mimeType: 'audio/wav',
      buffer: wavBuffer,
    });

    await expect(page.getByTestId('selected-file-name')).toContainText('practice:day1.wav');
    await expect(page.getByTestId('threshold-slider')).toBeEnabled();
    await expect(page.getByTestId('generate-button')).toBeEnabled();
    await expect(page.getByTestId('generate-button')).toHaveText('ショットトラックを作成');

    // 4. Adjust threshold via preset (low = 15) and generate
    await page.getByTestId('threshold-preset-low').click();
    await expect(page.getByTestId('threshold-value')).toHaveText('現在値: 15 / 100');
    await expect(page.getByTestId('threshold-preset-low')).toHaveAttribute('aria-pressed', 'true');

    await page.getByTestId('generate-button').click();
    await expect(page.getByTestId('status-message')).toContainText('2 件のショットを検出し', {
      timeout: 15_000,
    });

    // Verify audio player and standalone WAV download link
    const player = page.getByTestId('result-audio-player');
    await expect(player).toBeVisible();
    expect(await player.getAttribute('src')).toMatch(/^blob:/);

    const downloadLink = page.getByTestId('download-wav-link');
    await expect(downloadLink).toBeVisible();
    await expect(downloadLink).toHaveAttribute('download', 'practice_day1_shots.wav');
    await expect(page.getByTestId('generate-button')).toHaveText('この閾値で再生成');

    // Trigger real download and verify RIFF/WAVE header
    const [download] = await Promise.all([page.waitForEvent('download'), downloadLink.click()]);
    expect(download.suggestedFilename()).toBe('practice_day1_shots.wav');
    const downloadedPath = await download.path();
    expect(downloadedPath).toBeTruthy();
    const downloadedBytes = readFileSync(downloadedPath!);
    expect(downloadedBytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(downloadedBytes.subarray(8, 12).toString('ascii')).toBe('WAVE');

    // 5. Raise threshold to 100 -> 0 shots detected -> empty notice
    await page.getByTestId('threshold-slider').fill('100');
    await expect(page.getByTestId('threshold-value')).toHaveText('現在値: 100 / 100');
    await page.getByTestId('generate-button').click();

    await expect(page.getByTestId('empty-result-notice')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('result-audio-player')).toHaveCount(0);
    await expect(page.getByTestId('download-wav-link')).toHaveCount(0);

    // 6. Lower threshold via preset (standard = 30) and re-generate -> completed
    await page.getByTestId('threshold-preset-standard').click();
    await page.getByTestId('generate-button').click();
    await expect(page.getByTestId('result-audio-player')).toBeVisible({ timeout: 15_000 });

    // 7. Invalid (0-byte) file -> error alert & controls disabled -> recover with valid file
    await page.getByTestId('file-input').setInputFiles({
      name: 'empty.wav',
      mimeType: 'audio/wav',
      buffer: Buffer.alloc(0),
    });
    await expect(page.getByTestId('error-alert')).toBeVisible();
    await expect(page.getByTestId('threshold-slider')).toBeDisabled();
    await expect(page.getByTestId('generate-button')).toBeDisabled();
    await expect(page.getByTestId('result-audio-player')).toHaveCount(0);

    // 8. Select another valid file -> error cleared, threshold preserved (30), button label reset
    await page.getByTestId('file-input').setInputFiles({
      name: 'second-round.wav',
      mimeType: 'audio/wav',
      buffer: wavBuffer,
    });
    await expect(page.getByTestId('error-alert')).toHaveCount(0);
    await expect(page.getByTestId('selected-file-name')).toContainText('second-round.wav');
    await expect(page.getByTestId('threshold-value')).toHaveText('現在値: 30 / 100');
    await expect(page.getByTestId('generate-button')).toHaveText('ショットトラックを作成');
    await expect(page.getByTestId('privacy-footer')).toBeVisible();

    expect(externalRequests).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(cspConsoleErrors).toEqual([]);
  });
});
