export interface RecordingAudioElement {
  pause(): void;
  removeAttribute(name: string): void;
  load(): void;
}

type RevokeObjectUrl = (url: string) => void;

/**
 * Owns the browser resources used by a recording player.
 *
 * Assigning a downloaded object URL must not tear down the audio element:
 * React commits the new `src` before running cleanup from the preceding
 * render. Element teardown is therefore reserved for component disposal.
 */
export class RecordingAudioLifecycle {
  private audio: RecordingAudioElement | null = null;
  private objectUrl: string | null = null;
  private readonly revokeObjectUrl: RevokeObjectUrl;

  constructor(revokeObjectUrl: RevokeObjectUrl = URL.revokeObjectURL) {
    this.revokeObjectUrl = revokeObjectUrl;
  }

  attach(audio: RecordingAudioElement | null): void {
    this.audio = audio;
  }

  replaceObjectUrl(nextUrl: string): void {
    if (this.objectUrl && this.objectUrl !== nextUrl) {
      this.revokeObjectUrl(this.objectUrl);
    }
    this.objectUrl = nextUrl;
  }

  dispose(): void {
    if (this.audio) {
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
      this.audio = null;
    }
    if (this.objectUrl) {
      this.revokeObjectUrl(this.objectUrl);
      this.objectUrl = null;
    }
  }
}
