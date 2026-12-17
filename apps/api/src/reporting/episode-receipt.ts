import type { EpisodeDay, EpisodeSummary } from '../lib/ed-episode';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function readable(value: string): string {
  return value.replace(/[_-]+/g, ' ');
}

/**
 * The weekly evidence pack's PHI shapes, enforced a SECOND time here.
 *
 * The real guarantee is at the writer (`recordHeatherAction` refuses a summary
 * / proposedAction / verification carrying any of these, or the patient's
 * name), so nothing matching should ever reach this renderer. This is
 * belt-and-braces for rows written before that guard existed, or by a future
 * path that forgets it: a receipt is an artifact people forward, so a match is
 * replaced with "[redacted]" rather than rendered. A name cannot be caught
 * here — the renderer has only initials — which is exactly why the writer, not
 * the renderer, is the enforcement point.
 */
const RECEIPT_PHI_PATTERNS: readonly RegExp[] = [
  /\+?1?\s*\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/g,
  /\b(19|20)\d{2}-\d{2}-\d{2}\b/g,
  /\b\d{1,2}\/\d{1,2}\/(19|20)\d{2}\b/g,
  /\b(dob|date of birth|phone|mrn)\s*[:=]\s*\S+/gi,
];

/** Replace any PHI-shaped value in free text with "[redacted]". */
export function redactReceiptPhi(text: string): string {
  let out = text;
  for (const pattern of RECEIPT_PHI_PATTERNS) {
    out = out.replace(pattern, '[redacted]');
  }
  return out;
}

function itemList(items: Array<{ summary: string }>): string {
  if (items.length === 0) return '<li style="color:#7A7370">None recorded</li>';
  return items.map((item) => `<li>${escapeHtml(redactReceiptPhi(item.summary))}</li>`).join('');
}

function renderDay(day: EpisodeDay): string {
  const hasActivity =
    day.found.length + day.heatherDid.length + day.handedOff.length + day.touchpoints.length > 0;
  if (!hasActivity) {
    return `<section style="margin-top:14px;padding:14px;border:1px solid #E6E1DC;border-radius:12px"><h3 style="margin:0;font-size:15px;color:#4E7BA6">Day ${day.day}</h3><p style="margin:6px 0 0;color:#7A7370;font-size:13px">No recorded activity.</p></section>`;
  }
  return `<section style="margin-top:14px;padding:14px;border:1px solid #E6E1DC;border-radius:12px">
    <h3 style="margin:0;font-size:15px;color:#4E7BA6">Day ${day.day}</h3>
    <div style="margin-top:8px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#7A7370">Found</div>
    <ul style="margin:4px 0 0;padding-left:20px;font-size:13px;line-height:1.55">${itemList(day.found)}</ul>
    <div style="margin-top:8px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#7A7370">Heather did</div>
    <ul style="margin:4px 0 0;padding-left:20px;font-size:13px;line-height:1.55">${itemList(day.heatherDid)}</ul>
    <div style="margin-top:8px;font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#7A7370">Handed off</div>
    <ul style="margin:4px 0 0;padding-left:20px;font-size:13px;line-height:1.55">${itemList(day.handedOff)}</ul>
  </section>`;
}

export function renderEpisodeReceiptHtml(summary: EpisodeSummary): string {
  const closeOutSentence = `Episode closed: ${summary.closeOut.found} found, ${summary.closeOut.closedByHeather} closed by Heather, ${summary.closeOut.closedWithPatient} closed with the patient, ${summary.closeOut.handedOff} handed off, ${summary.closeOut.stillOpen} still open.`;
  const followUp = summary.closeOut.followUp;
  const comprehension = summary.closeOut.comprehension;
  const coverage = summary.closeOut.coverage;
  const escalations = summary.closeOut.escalations;
  const promises = summary.closeOut.promises;
  const reachRate = summary.closeOut.reachRate;
  const readerAgreement =
    comprehension.readerAgreementPct === null
      ? 'not available'
      : `${comprehension.readerAgreementPct}%`;

  return `<!doctype html><html><head><meta charset="utf-8"><title>Heather episode receipt</title></head><body style="margin:0;padding:24px;background:linear-gradient(135deg,#ffffff 0%,#AFCFF1 55%,#FDB6AA 100%);font-family:Poppins,Arial,sans-serif;color:#2B2A29">
<div style="max-width:720px;margin:0 auto;background:#fff;border-radius:20px;padding:28px;box-shadow:0 8px 30px rgba(0,0,0,.06)">
  <p style="margin:0;font-size:18px;line-height:1.5;font-weight:600;color:#2B2A29">${escapeHtml(closeOutSentence)}</p>
  <div style="margin-top:14px;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#D2553F;font-weight:600">MedComm · Heather episode receipt</div>
  <h1 style="margin:6px 0 2px;font-size:24px;font-weight:600">${escapeHtml(summary.patientLabel)}</h1>
  <p style="margin:0;color:#7A7370;font-size:14px">${escapeHtml(summary.pathway.diagnosisLabel)} · ${escapeHtml(summary.pathway.payerClass)} · ${escapeHtml(summary.pathway.language)} · ${escapeHtml(summary.pathway.presetKey)}</p>

  <div style="margin-top:18px;padding:16px;border-radius:14px;background:#F7F4F1">
    <div style="font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#7A7370">Close-out</div>
    <div style="font-size:14px;line-height:1.6;margin-top:4px">
      Follow-up: ${followUp.required ? 'required' : 'not required'}, ${escapeHtml(readable(followUp.status))}${followUp.bookedBy ? `, booked by ${escapeHtml(readable(followUp.bookedBy))}` : ''}${followUp.destinationLabel ? `, destination ${escapeHtml(followUp.destinationLabel)}` : ''}.<br>
      Comprehension: ${comprehension.requiredItems} required, ${comprehension.correctAtClose} correct at close, ${comprehension.reTaught} re-taught; reader agreement ${readerAgreement}.<br>
      Coverage: ${escapeHtml(coverage.payerClass)}, confirmed by ${escapeHtml(coverage.confirmedBy ?? 'not recorded')}, ${coverage.conflict ? 'conflict recorded' : 'no conflict recorded'}.<br>
      Escalations: ${escalations.emergency} emergency, ${escalations.urgent} urgent, ${escalations.verified} verified.<br>
      Promises: ${promises.made} made, ${promises.kept} kept, ${promises.open} open.<br>
      Reach: ${reachRate.reached} reached of ${reachRate.planned} planned.
    </div>
  </div>

  <div style="margin-top:20px;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#D2553F;font-weight:600">Day-by-day episode</div>
  ${summary.days.map(renderDay).join('\n  ')}
  <div style="margin-top:16px;font-size:11.5px;color:#7A7370">De-identified episode receipt — participant reference is limited to initials and short ID.</div>
</div></body></html>`;
}
