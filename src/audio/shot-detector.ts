import type {
  AudioProcessingError,
  DecodedAudio,
  Result,
  ShotDetector,
  ShotDetectorOptions,
  ShotSegment,
} from '../types/audio';
import { AudioWorkerBridge, getSharedAudioWorkerBridge } from './audio-worker-bridge';

export { calculateRmsThreshold, clampThresholdLevel } from './shot-detection-core';

export class RmsShotDetector implements ShotDetector {
  private readonly bridge: AudioWorkerBridge;

  constructor(bridge: AudioWorkerBridge = getSharedAudioWorkerBridge()) {
    this.bridge = bridge;
  }

  detectShots(
    decoded: DecodedAudio,
    thresholdLevel: number,
    options?: ShotDetectorOptions
  ): Promise<Result<ShotSegment[], AudioProcessingError>> {
    return this.bridge.detectShots(decoded, thresholdLevel, options);
  }
}

export function createShotDetector(bridge?: AudioWorkerBridge): ShotDetector {
  return new RmsShotDetector(bridge);
}
