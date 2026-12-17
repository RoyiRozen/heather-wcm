/**
 * Enrollment scan: browser-side types shared by the hook, the tray, the camera,
 * the page viewer and the result summary (PLAN sections 3.15 and 3.16).
 * Types only; nothing runs on import.
 *
 * The reducer's state type (ScanUiState) lives in scan-model.ts, not here.
 */
import type {
  EdDiagnosisKey,
  ProtocolTileId,
  ScanEditedSections,
  ScanPageView,
  ScanPhone,
  ScanResult,
  ScanSource,
} from '../../api/enrollment-scans';

export type TrayStage = 'preparing' | 'queued' | 'uploading' | 'reading' | 'done' | 'failed';

export type LocalPageError =
  | 'network' | 'create_failed' | 'decode_failed' | 'heic_unsupported' | 'too_large'
  | 'page_limit' | 'upload_limit' | 'unsupported_type' | 'interrupted' | 'expired'
  | 'busy' | 'closed' | 'rate_limited' | 'signed_out';

export interface TrayPage {
  localId: string;
  clientPageId: string;
  number: number;                 // display number (server's when known, else local order)
  thumbUrl: string | null;        // object URL of a 240 px thumbnail; null after a restore
  fullUrl: string | null;         // object URL of the normalized photo; null after a restore
  stage: TrayStage;
  view: ScanPageView | null;      // the last server view of this page
  localError: LocalPageError | null;
  attempts: number;
}

export type ChipTone = 'good' | 'watch' | 'bad' | 'busy';

export interface UseEnrollmentScan {
  enabled: boolean;
  scanId: string | null;
  pages: TrayPage[];              // active pages in display order
  activeCount: number;
  maxPages: number;
  busy: 'idle' | 'starting' | 'uploading' | 'reading' | 'extracting' | 'attaching';
  canRead: boolean;
  hasScan: boolean;
  result: ScanResult | null;
  resultVersion: number;          // +1 for every new extraction result
  readError: 'failed' | 'no_readable_pages' | 'expired' | null;
  /** The name typed on the form ("First Last") that was sent with the read behind `result`; null when none was. */
  typedAtRead: string | null;
  restoreOffer: { pageCount: number } | null;
  retakeTarget: string | null;    // localId the next photo replaces
  /** Nov 6, 2026: an upload is paused until the device is back online. */
  waitingForNetwork: boolean;
  addImages(files: Blob[], source: ScanSource): Promise<void>;
  addCaptured(image: NormalizedImage, source: ScanSource): void;
  // "Done" in the camera: read when every page came back good, with the name typed on the form (if any).
  finishCapture(typed?: { typedFirstName?: string; typedLastName?: string }): void;
  retake(localId: string): void;
  cancelRetake(): void;           // safe to call at any time; a no-op without a target
  remove(localId: string): Promise<void>;
  retry(localId: string): void;
  read(typed: { typedFirstName?: string; typedLastName?: string }): Promise<void>;
  /** Discards the scan (and a pending restore offer). `keepalive`: the page is going away (pagehide). */
  startOver(opts?: { keepalive?: boolean }): Promise<void>;
  acceptRestore(): Promise<void>;
  declineRestore(): Promise<void>;
  attach(
    patientId: string,
    opts?: { confirmSamePatient?: boolean; edited?: ScanEditedSections }
  ): Promise<{ ok: true } | { ok: false; reason: 'failed' | 'expired' | 'mixed_papers' }>;
  clearAfterEnroll(): void;
}

export interface NormalizedImage { blob: Blob; thumb: Blob; width: number; height: number; normalized: boolean }

// ---------------------------------------------------------------------------
// Component props (PLAN section 3.16)
// ---------------------------------------------------------------------------

export interface CameraCaptureProps {
  open: boolean;
  activeCount: number;
  maxPages: number;
  recent: Array<{ localId: string; thumbUrl: string | null; number: number; tone: ChipTone }>; // last 4 pages
  onCapture(image: NormalizedImage): void;
  onDone(): void;
  onClose(): void;
  onUsePhoneCameraApp(): void;
  onUploadInstead(): void;
  /** Set while the next photo retakes this page: the labels name it and the page limit does not apply. */
  retakePageNumber?: number | null;
}

export interface ScanTrayProps {
  scan: UseEnrollmentScan;
  onTakePhotos(): void;
  onUpload(): void;
  onView(localId: string): void;
  onRead(): void;
  phoneCameraMode: boolean;       // true after the in-page camera failed: show "Take another page"
}

export interface PagePreviewModalProps {
  open: boolean;
  pages: TrayPage[];
  startLocalId: string | null;
  onClose(): void;
  onRetake?(localId: string): void;
}

export interface ScanResultSummaryProps {
  result: ScanResult;
  filledCount: number;
  withheld: boolean;
  onConfirmSamePatient(): void;
  phoneUsed: string | null;
  onUsePhone(phone: ScanPhone): void;
  protocolHint: { id: ProtocolTileId; name: string } | null;
  onUseProtocol(id: ProtocolTileId): void;
  edDiagnosisHint: { key: EdDiagnosisKey; label: string } | null;
  onUseEdDiagnosis(key: EdDiagnosisKey): void;
  onViewPapers(): void;
}
