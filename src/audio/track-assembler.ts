import type {
  AudioProcessingError,
  DecodedAudio,
  Result,
  ShotSegment,
  ShotTrack,
  SourceAudio,
  TrackAssembler,
  TrackAssemblerOptions,
} from '../types/audio';
import { AudioWorkerBridge, getSharedAudioWorkerBridge } from './audio-worker-bridge';

export class WavTrackAssembler implements TrackAssembler {
  private readonly bridge: AudioWorkerBridge;

  constructor(bridge: AudioWorkerBridge = getSharedAudioWorkerBridge()) {
    this.bridge = bridge;
  }

  assembleTrack(
    decoded: DecodedAudio,
    segments: ShotSegment[],
    source: SourceAudio,
    options?: TrackAssemblerOptions
  ): Promise<Result<ShotTrack, AudioProcessingError>> {
    return this.bridge.assembleTrack(decoded, segments, source, options);
  }
}

export function createTrackAssembler(bridge?: AudioWorkerBridge): TrackAssembler {
  return new WavTrackAssembler(bridge);
}
