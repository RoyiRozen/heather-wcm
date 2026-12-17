/**
 * The offline care-loop receipt (close the loop, C8.1). Pure HTML string:
 * initials and short ids only, inline styles, no scripts, no external assets
 * (it opens with the Wi-Fi off). Brand: white → Sky → Peach wash, Poppins with
 * Arial fallback, warm status pills, no colored strokes.
 */
import type { CareLoopSimResult, SimLoopOutcome } from '../lib/care-loops/simulation';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const TONE: Record<string, { fg: string; bg: string; label: string }> = {
  closed_verified: { fg: '#4E8C73', bg: '#E5F0EA', label: 'Done · verified' },
  closed_reported: { fg: '#4E7BA6', bg: '#EAF2FA', label: 'Done · patient said' },
  handed_off: { fg: '#D2553F', bg: '#FBE7E0', label: 'Needs a person' },
  waived: { fg: '#6B6B6B', bg: '#EFEFEF', label: 'Waived' },
  open: { fg: '#B57A43', bg: '#F8EADB', label: 'In progress' },
  working: { fg: '#B57A43', bg: '#F8EADB', label: 'In progress' },
  waiting_external: { fg: '#B57A43', bg: '#F8EADB', label: 'In progress' },
};

const SOURCE: Record<string, string> = { ehr: 'EHR', payer: 'Payer', third_party_call: 'Call', care_team: 'Care team', teach_back: 'Teach-back', patient_report: 'Patient said' };

function pill(text: string, fg: string, bg: string): string {
  return `<span style="display:inline-block;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:600;color:${fg};background:${bg};white-space:nowrap">${esc(text)}</span>`;
}

function loopRow(l: SimLoopOutcome): string {
  const tone = TONE[l.status] ?? TONE.open;
  const pills = [
    pill(tone.label, tone.fg, tone.bg),
    l.verifiedBy ? pill(SOURCE[l.verifiedBy] ?? l.verifiedBy, '#4E7BA6', '#EAF2FA') : '',
    l.testMode ? pill('Test mode', '#6E6A9E', '#EEEDF6') : '',
    l.mockPayer ? pill('Mock payer', '#6E6A9E', '#EEEDF6') : '',
  ].join(' ');
  const when = l.closedAtHour !== null ? `closed at +${l.closedAtHour} h` : l.handoffReason ? l.handoffReason.replace(/_/g, ' ') : 'still open at day 7';
  return `<tr><td style="padding:8px 0;border-top:1px solid #E6E1DC">${esc(l.title.charAt(0).toUpperCase() + l.title.slice(1))}</td><td style="padding:8px 0;border-top:1px solid #E6E1DC">${pills}</td><td style="padding:8px 0;border-top:1px solid #E6E1DC;color:#6B6B6B">${esc(when)}${l.patientAsks ? ` · ${l.patientAsks} ask` : ''}</td></tr>`;
}

export function renderCareLoopReceiptHtml(result: CareLoopSimResult): string {
  const t = result.metrics.total;
  const kpi = (value: string, labelText: string) =>
    `<div style="flex:1;min-width:140px;background:#fff;border:1px solid #E6E1DC;border-radius:14px;padding:14px"><div style="font-size:26px;font-weight:600;color:#2B2A29">${esc(value)}</div><div style="font-size:12px;color:#6B6B6B">${esc(labelText)}</div></div>`;
  const patients = result.patients
    .map(
      (p) => `<section style="background:rgba(255,255,255,0.85);border:1px solid #E6E1DC;border-radius:16px;padding:18px;margin-top:18px">
<h2 style="margin:0 0 4px;font-size:18px">${esc(p.initials)} <span style="color:#6B6B6B;font-weight:500">#${esc(p.shortId)} · ${p.language === 'es' ? 'Spanish' : 'English'}</span></h2>
<table style="width:100%;border-collapse:collapse;font-size:14px">${p.loops.map(loopRow).join('')}</table>
${p.receipts.map((r) => `<div style="margin-top:12px;font-size:13px;color:#2B2A29"><div style="font-weight:600;margin-bottom:4px">Receipt text · ${esc(r.label)}</div><pre style="margin:0;white-space:pre-wrap;font-family:inherit;background:#F7F4F1;border-radius:10px;padding:10px">${esc(r.text)}</pre></div>`).join('')}
</section>`
    )
    .join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Care loop receipt</title></head>
<body style="margin:0;font-family:Poppins, Arial, sans-serif;color:#2B2A29;background:linear-gradient(160deg,#FFFFFF 0%,#AFCFF1 55%,#FDB6AA 100%);min-height:100vh">
<main style="max-width:880px;margin:0 auto;padding:28px 16px 48px">
<div style="font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#4E7BA6;font-weight:600">MedComm · Close the loop · synthetic demo</div>
<h1 style="margin:6px 0 4px;font-size:28px">What Heather closed in 7 days</h1>
<p style="margin:0;color:#6B6B6B;font-size:14px">Two fictional patients, simulated on the real planner and ladder. Initials and short ids only. Payer answers are test mode or a mock payer.</p>
<div style="display:flex;flex-wrap:wrap;gap:12px;margin-top:18px">
${kpi(`${t.autonomousResolutionRatePct ?? '—'}%`, `resolved with no care-team touch (${t.resolvedAlone}/${t.identified})`)}
${kpi(`${t.verifiedClosureRatePct ?? '—'}%`, 'of closed loops verified by a source')}
${kpi(String(t.patientAsksPerClosedLoop ?? '—'), 'patient asks per closed loop')}
${kpi(t.medianHoursToClosure === null ? '—' : `${t.medianHoursToClosure} h`, 'median time to closure')}
</div>
${patients}
<p style="margin-top:22px;font-size:12px;color:#6B6B6B">Generated by npm run sim:care-loops. Clinical timing rows are unsigned drafts pending clinician review.</p>
</main></body></html>
`;
}
