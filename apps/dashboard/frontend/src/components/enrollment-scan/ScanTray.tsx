/**
 * Enrollment scan: the page tray on the enrollment gate (PLAN section 3.16).
 *
 * One card per page (thumbnail, "Page N", a status pill and View, Retake,
 * Remove, Try again), then Add page, Read pages and Start over (with an inline
 * confirm). Shows the restore offer after a reload, the reading spinner, read
 * errors and the flagged-pages prompt. Status is a pill only; the page being
 * retaken gets the single neutral Sky outline.
 */
import { useState } from 'react';
import type { CSSProperties } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Eye,
  FileText,
  LoaderCircle,
  RotateCcw,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { ENROLLMENT_SCAN_COPY as COPY } from '../../lib/enrollment-scan/copy';
import {
  CHIP_TONE_STYLE,
  PILL_TEXT_COLOR,
  canRetryPage,
  isFlaggedPage,
  trayPill,
} from '../../lib/enrollment-scan/scan-model';
import type { ChipTone, ScanTrayProps, TrayPage } from '../../lib/enrollment-scan/types';

const INK = '#111111';
const GRAY = '#4b5563';
const SKY = '#A7CFF2';
const SKY_DEEP = '#4E7BA6';
/** Sky, darkened so a white digit on it reads at 8.2:1 (white on SKY_DEEP is only 4.46:1). */
const BADGE_FILL = '#33526f';
const ELEVATED = '#EAF6FF';

const THUMB_WIDTH = 64;
const THUMB_HEIGHT = 86;

const smallButton: CSSProperties = { minHeight: 44, minWidth: 44 };
/** View, Retake and Remove: icon above the label, so the three always share one row, even at 320 px. */
const stackedButton: CSSProperties = { minHeight: 52 };
// `!` because tokens.css (.cc-btn, .cc-btn--sm) loads after the Tailwind utilities.
// 11 px only below 360 px wide, where a 12 px "Remove" would leave under 2 px to spare.
const STACKED_BUTTON_CLASS =
  'cc-btn cc-btn--sm min-w-0 !flex-col !gap-1 !px-0.5 !py-1.5 !text-[11px] min-[360px]:!text-[12px]';

const PILL_ICON: Record<ChipTone, LucideIcon> = {
  good: CheckCircle2,
  watch: AlertTriangle,
  bad: XCircle,
  busy: LoaderCircle,
};

function PageCard({
  page,
  total,
  selected,
  locked,
  onView,
  onRetake,
  onRemove,
  onRetry,
}: {
  page: TrayPage;
  total: number;
  selected: boolean;
  locked: boolean;
  onView(): void;
  onRetake(): void;
  onRemove(): void;
  onRetry(): void;
}) {
  const pill = trayPill(page);
  const fill = CHIP_TONE_STYLE[pill.tone];
  const Icon = PILL_ICON[pill.tone];
  return (
    <li
      className="flex flex-col gap-2.5 rounded-xl border bg-white p-3"
      style={{
        borderColor: selected ? SKY : 'var(--cc-line-strong, #e5e7eb)',
        boxShadow: selected ? `0 0 0 2px ${SKY}` : undefined,
      }}
    >
      <div className="flex items-start gap-3">
        <div className="relative flex-shrink-0">
          <button
            type="button"
            onClick={onView}
            aria-label={COPY.tray.pageLabel(page.number)}
            className="block overflow-hidden"
            style={{
              width: THUMB_WIDTH,
              height: THUMB_HEIGHT,
              borderRadius: 10,
              border: '1px solid var(--cc-line, #e5e7eb)',
              background: ELEVATED,
            }}
          >
            {page.thumbUrl ? (
              <img src={page.thumbUrl} alt="" className="h-full w-full" style={{ objectFit: 'cover' }} />
            ) : (
              <span className="flex h-full w-full items-center justify-center" style={{ color: SKY_DEEP }}>
                <FileText size={22} aria-hidden="true" />
              </span>
            )}
          </button>
          {/* The page number on the thumbnail's top-left corner. */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute flex items-center justify-center rounded-full text-[12px] font-semibold leading-none tabular-nums"
            style={{
              top: -6,
              left: -6,
              width: 22,
              height: 22,
              background: BADGE_FILL,
              color: '#ffffff',
              boxShadow: '0 0 0 2px #ffffff',
            }}
          >
            {page.number}
          </span>
        </div>
        {/* Below 360 px this column is about 102 px wide, so the heading and the pill
            step down one size, and a long pill label may wrap to a second line
            (the radius stays a pill's) instead of running past the card. */}
        <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
          <p
            className="text-[13px] font-semibold leading-snug min-[360px]:text-[14px]"
            style={{ color: 'var(--cc-ink, #111111)' }}
          >
            {COPY.tray.pageOf(page.number, total)}
          </p>
          <span
            className="inline-flex min-h-[28px] w-fit max-w-full items-center gap-1.5 rounded-[14px] px-2 py-1 text-left text-[12px] font-semibold leading-tight min-[360px]:px-2.5 min-[360px]:text-[13px]"
            style={{ background: fill.background, color: PILL_TEXT_COLOR[pill.tone] }}
          >
            <Icon
              size={14}
              className={pill.tone === 'busy' ? 'flex-shrink-0 animate-spin' : 'flex-shrink-0'}
              style={{ color: fill.color }}
              aria-hidden="true"
            />
            {pill.label}
          </span>
        </div>
      </div>
      {/* The reason a page needs a look, at the card's full width (not in the narrow
          column beside the thumbnail), so a flagged card stays close to a good one's height. */}
      {pill.detail && (
        <p className="text-[13px] leading-snug" style={{ color: 'var(--cc-ink-soft, #4b5563)' }}>
          {pill.detail}
        </p>
      )}
      <div className="grid grid-cols-3 gap-1.5">
        {canRetryPage(page) && (
          <button
            type="button"
            className="cc-btn cc-btn--sm col-span-3"
            style={smallButton}
            onClick={onRetry}
            disabled={locked}
          >
            <RotateCcw size={14} aria-hidden="true" />
            {COPY.tray.tryAgain}
          </button>
        )}
        <button type="button" className={STACKED_BUTTON_CLASS} style={stackedButton} onClick={onView}>
          <Eye size={16} aria-hidden="true" />
          {COPY.tray.view}
        </button>
        <button
          type="button"
          className={STACKED_BUTTON_CLASS}
          style={stackedButton}
          onClick={onRetake}
          disabled={locked}
        >
          <Camera size={16} aria-hidden="true" />
          {COPY.tray.retake}
        </button>
        <button
          type="button"
          className={STACKED_BUTTON_CLASS}
          style={stackedButton}
          onClick={onRemove}
          disabled={locked}
        >
          <Trash2 size={16} aria-hidden="true" />
          {COPY.tray.remove}
        </button>
      </div>
    </li>
  );
}

export default function ScanTray({ scan, onTakePhotos, onUpload, onView, onRead, phoneCameraMode }: ScanTrayProps) {
  const [confirmStartOver, setConfirmStartOver] = useState(false);

  if (!scan.enabled) return null;

  // Restore offer after a reload: Continue or Start over.
  if (scan.restoreOffer) {
    return (
      <div className="rounded-xl border bg-white p-4" style={{ borderColor: 'var(--cc-line-strong, #e5e7eb)' }}>
        <p className="text-sm" style={{ color: INK }}>
          {COPY.tray.restore(scan.restoreOffer.pageCount)}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            className="cc-btn cc-btn--primary cc-btn--sm min-h-[44px]"
            onClick={() => void scan.acceptRestore()}
          >
            {COPY.tray.continue}
          </button>
          <button type="button" className="cc-btn cc-btn--sm min-h-[44px]" onClick={() => void scan.declineRestore()}>
            {COPY.tray.startOver}
          </button>
        </div>
      </div>
    );
  }

  const extracting = scan.busy === 'extracting';
  const locked = extracting || scan.busy === 'attaching';
  const pagesMoving = scan.busy === 'uploading' || scan.busy === 'reading' || scan.busy === 'starting';
  const anyFlagged = !pagesMoving && !extracting && !scan.result && scan.pages.some(isFlaggedPage);
  // "Press Read pages to use them as they are" only when Read pages can actually be pressed;
  // with only unusable pages flagged, say that none could be read instead.
  const showFlagged = anyFlagged && scan.canRead;
  const showNoneReadable = anyFlagged && !scan.canRead && !scan.readError;
  const atLimit = scan.activeCount >= scan.maxPages;

  const retakePage = (localId: string) => {
    scan.retake(localId);
    onTakePhotos();
  };

  return (
    <div className="rounded-xl border p-4" style={{ borderColor: 'var(--cc-line-strong, #e5e7eb)', background: '#FAFBFC' }}>
      <p className="text-sm font-semibold" style={{ color: INK }}>
        {COPY.tray.count(scan.activeCount)}
      </p>

      {scan.pages.length > 0 && (
        <ul
          className="mt-3 grid gap-3"
          // min(230px, 100%): on a 320 px phone the tray is narrower than 230 px.
          style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(230px, 100%), 1fr))' }}
        >
          {scan.pages.map((page) => (
            <PageCard
              key={page.localId}
              page={page}
              total={scan.activeCount}
              selected={scan.retakeTarget === page.localId}
              locked={locked}
              onView={() => onView(page.localId)}
              onRetake={() => retakePage(page.localId)}
              onRemove={() => void scan.remove(page.localId)}
              onRetry={() => scan.retry(page.localId)}
            />
          ))}
        </ul>
      )}

      {scan.waitingForNetwork && (
        <p role="status" className="mt-3 flex items-center gap-2 text-sm" style={{ color: '#B57A43' }}>
          <LoaderCircle size={16} className="flex-shrink-0 animate-spin" aria-hidden="true" />
          {COPY.tray.waitingForNetwork}
        </p>
      )}

      {extracting && (
        <p role="status" className="mt-3 flex items-center gap-2 text-sm" style={{ color: SKY_DEEP }}>
          <LoaderCircle size={16} className="flex-shrink-0 animate-spin" aria-hidden="true" />
          {COPY.tray.reading}
        </p>
      )}

      {!extracting && scan.readError && (
        <div role="alert" className="mt-3 rounded-lg px-3 py-2 text-sm" style={{ background: '#FBE7E0', color: '#D2553F' }}>
          <p>
            {scan.readError === 'no_readable_pages'
              ? COPY.tray.noReadablePages
              : scan.readError === 'expired'
                ? COPY.tray.expired
                : COPY.tray.readFailed}
          </p>
          {scan.readError === 'failed' && (
            <button
              type="button"
              className="cc-btn cc-btn--sm mt-2 min-h-[44px]"
              onClick={onRead}
              // Read pages may be held while a removed page is still being cleared off the server;
              // Try again re-runs that cleanup before it reads, so it only needs a settled tray.
              disabled={scan.busy !== 'idle' || scan.pages.length === 0}
            >
              {COPY.tray.tryAgain}
            </button>
          )}
        </div>
      )}

      {showFlagged && (
        <p className="mt-3 rounded-lg px-3 py-2 text-sm" style={{ background: '#F8EADB', color: '#B57A43' }}>
          {COPY.tray.flagged}
        </p>
      )}

      {showNoneReadable && (
        <p className="mt-3 rounded-lg px-3 py-2 text-sm" style={{ background: '#F8EADB', color: '#B57A43' }}>
          {COPY.tray.noReadablePages}
        </p>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="cc-btn cc-btn--sm min-h-[44px]"
          onClick={onTakePhotos}
          disabled={locked || (atLimit && !scan.retakeTarget)}
        >
          <Camera size={14} aria-hidden="true" />
          {phoneCameraMode ? COPY.tray.takeAnother : COPY.tray.addPage}
        </button>
        <button
          type="button"
          className="cc-btn cc-btn--sm min-h-[44px]"
          onClick={onUpload}
          disabled={locked || (atLimit && !scan.retakeTarget)}
        >
          <Upload size={14} aria-hidden="true" />
          {COPY.camera.uploadInstead}
        </button>
        <button
          type="button"
          className="cc-btn cc-btn--primary cc-btn--sm min-h-[44px]"
          onClick={onRead}
          disabled={!scan.canRead || scan.busy !== 'idle'}
        >
          {COPY.tray.read}
        </button>
        {!confirmStartOver ? (
          <button
            type="button"
            className="ml-auto min-h-[44px] px-2 text-sm underline underline-offset-2"
            style={{ color: GRAY }}
            onClick={() => setConfirmStartOver(true)}
            disabled={locked}
          >
            {COPY.tray.startOver}
          </button>
        ) : (
          <div className="ml-auto flex flex-wrap items-center gap-2" role="group" aria-label={COPY.tray.startOver}>
            <span className="text-sm" style={{ color: INK }}>
              {COPY.tray.startOverConfirm(scan.activeCount)}
            </span>
            <button
              type="button"
              className="cc-btn cc-btn--danger cc-btn--sm min-h-[44px]"
              disabled={locked}
              onClick={() => {
                setConfirmStartOver(false);
                void scan.startOver();
              }}
            >
              {COPY.tray.removeAll}
            </button>
            <button type="button" className="cc-btn cc-btn--sm min-h-[44px]" onClick={() => setConfirmStartOver(false)}>
              {COPY.tray.cancel}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
