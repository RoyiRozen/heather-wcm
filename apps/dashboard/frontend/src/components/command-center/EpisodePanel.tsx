/**
 * EpisodePanel — one patient, seven days, one pathway.
 *
 * Renders an `EpisodeSummary` and nothing else: it takes the summary as a
 * prop, fetches nothing, and knows nothing about where the rows came from.
 * The episode simulation passes it a fictional archetype today; the patient
 * page will pass it a real patient's assembled episode, unchanged.
 *
 * Day 0 to 7 read as columns on desktop and stack on a phone. Each day shows
 * its touchpoints as small pills, then what Heather found, what she did, and
 * what reached a navigator — every handoff carrying its proposed action and
 * whether the patient was told a human would follow up.
 *
 * Brand rules: Poppins, warm accents, pill badges for status, a single neutral
 * Sky outline for emphasis, no colored left strokes. User-facing copy says
 * "navigator" for the care-manager role.
 */
import type { CSSProperties } from 'react';
import { CircleCheck, CircleDashed, Handshake, Search, UserRound } from 'lucide-react';
import type {
  EpisodeDay,
  EpisodeHandoff,
  EpisodeItem,
  EpisodeSummary,
  EpisodeTouchpoint,
} from '../../api/ed-episode';
import { KpiCard, SectionTitle } from './primitives';
import '../../lib/command-center/tokens.css';

/** Warm brand accents only — never saturated traffic-light colors. */
const STATUS_STYLE: Record<string, { bg: string; fg: string; label: string }> = {
  done: { bg: '#E5F0EA', fg: '#4E8C73', label: 'done' },
  reached: { bg: '#E5F0EA', fg: '#4E8C73', label: 'reached' },
  not_reached: { bg: '#FBE7E0', fg: '#D2553F', label: 'not reached' },
  skipped: { bg: '#F7F4F1', fg: '#7A7370', label: 'skipped' },
  deferred: { bg: '#F8EADB', fg: '#B57A43', label: 'deferred' },
  upcoming: { bg: '#EAF2FA', fg: '#4E7BA6', label: 'upcoming' },
};

const CARD: CSSProperties = {
  borderRadius: 14,
  border: '1px solid var(--cc-line, #E6E1DC)',
  background: '#fff',
  padding: 14,
};

function readable(value: string): string {
  return value.replace(/[_-]+/g, ' ');
}

function timeOf(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function TouchpointPill({ touchpoint }: { touchpoint: EpisodeTouchpoint }) {
  const tone = STATUS_STYLE[touchpoint.status] ?? STATUS_STYLE.upcoming;
  return (
    <span
      title={`${readable(touchpoint.purpose)}: ${tone.label}${
        touchpoint.reason ? ` (${readable(touchpoint.reason)})` : ''
      }`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        padding: '3px 9px',
        borderRadius: 999,
        background: tone.bg,
        color: tone.fg,
        fontSize: 11,
        fontWeight: 600,
        lineHeight: 1.4,
        maxWidth: '100%',
      }}
    >
      <span aria-hidden>{touchpoint.channel === 'call' ? '☏' : '✉'}</span>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {readable(touchpoint.purpose)}
      </span>
    </span>
  );
}

function ItemLine({ item }: { item: EpisodeItem }) {
  return (
    <li style={{ fontSize: 12.5, lineHeight: 1.5, color: 'var(--cc-ink, #2B2A29)' }}>
      <span style={{ color: '#7A7370' }}>{timeOf(item.at)} </span>
      {item.summary}
    </li>
  );
}

function HandoffLine({ handoff }: { handoff: EpisodeHandoff }) {
  return (
    <li
      style={{
        listStyle: 'none',
        marginTop: 6,
        padding: 10,
        borderRadius: 10,
        background: '#FBE7E0',
        fontSize: 12.5,
        lineHeight: 1.5,
      }}
    >
      <span
        style={{
          display: 'inline-block',
          padding: '2px 8px',
          borderRadius: 999,
          background: '#fff',
          color: '#D2553F',
          fontSize: 10.5,
          fontWeight: 700,
          letterSpacing: '.03em',
          textTransform: 'uppercase',
        }}
      >
        {readable(handoff.reason)}
      </span>
      <div style={{ marginTop: 5 }}>{handoff.summary}</div>
      <div style={{ marginTop: 4, color: '#8A4A38' }}>
        <strong style={{ fontWeight: 600 }}>Navigator:</strong> {handoff.proposedAction}
      </div>
      <div style={{ marginTop: 4, color: '#7A7370', fontSize: 11.5 }}>
        {handoff.promisedToPatientAt
          ? `Told the patient at ${timeOf(handoff.promisedToPatientAt)}`
          : 'Patient not yet told'}
        {handoff.promiseKeptAt ? ` · promise kept at ${timeOf(handoff.promiseKeptAt)}` : ''}
      </div>
    </li>
  );
}

function DayColumn({ day }: { day: EpisodeDay }) {
  const quiet =
    day.touchpoints.length + day.found.length + day.heatherDid.length + day.handedOff.length === 0;

  return (
    <section
      style={{
        ...CARD,
        opacity: quiet ? 0.65 : 1,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        minWidth: 0,
      }}
    >
      <header style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
        <span style={{ fontSize: 14, fontWeight: 600, color: '#4E7BA6' }}>Day {day.day}</span>
        <span style={{ fontSize: 11, color: '#7A7370' }}>{day.date}</span>
      </header>

      {day.touchpoints.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {day.touchpoints.map((touchpoint, index) => (
            <TouchpointPill key={`${touchpoint.purpose}-${index}`} touchpoint={touchpoint} />
          ))}
        </div>
      )}

      {quiet && <p style={{ margin: 0, fontSize: 12, color: '#7A7370' }}>No recorded activity.</p>}

      {day.found.length > 0 && (
        <div>
          <div className="cc-eyebrow" style={{ fontSize: 10.5 }}>
            Found
          </div>
          <ul style={{ margin: '3px 0 0', paddingLeft: 16 }}>
            {day.found.map((item) => (
              <ItemLine key={item.key} item={item} />
            ))}
          </ul>
        </div>
      )}

      {day.heatherDid.length > 0 && (
        <div>
          <div className="cc-eyebrow" style={{ fontSize: 10.5 }}>
            Heather did
          </div>
          <ul style={{ margin: '3px 0 0', paddingLeft: 16 }}>
            {day.heatherDid.map((item) => (
              <ItemLine key={item.key} item={item} />
            ))}
          </ul>
        </div>
      )}

      {day.handedOff.length > 0 && (
        <div>
          <div className="cc-eyebrow" style={{ fontSize: 10.5 }}>
            Handed to a navigator
          </div>
          <ul style={{ margin: '3px 0 0', padding: 0 }}>
            {day.handedOff.map((handoff) => (
              <HandoffLine key={handoff.key} handoff={handoff} />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function CloseOutCard({ episode }: { episode: EpisodeSummary }) {
  const { closeOut } = episode;
  const reconciles =
    closeOut.found ===
    closeOut.closedByHeather + closeOut.closedWithPatient + closeOut.handedOff + closeOut.stillOpen;

  const rows: Array<[string, string]> = [
    [
      'Follow-up',
      `${readable(closeOut.followUp.status)}${
        closeOut.followUp.bookedBy ? ` · booked by ${readable(closeOut.followUp.bookedBy)}` : ''
      }`,
    ],
    [
      'Teach-back',
      closeOut.comprehension.requiredItems === 0
        ? 'no required items'
        : `${closeOut.comprehension.correctAtClose} of ${closeOut.comprehension.requiredItems} correct · ${closeOut.comprehension.reTaught} re-taught`,
    ],
    [
      'Escalations',
      `${closeOut.escalations.emergency} emergency · ${closeOut.escalations.urgent} urgent · ${closeOut.escalations.verified} verified`,
    ],
    [
      'Promises to the patient',
      `${closeOut.promises.kept} kept of ${closeOut.promises.made} made${
        closeOut.promises.open ? ` · ${closeOut.promises.open} open` : ''
      }`,
    ],
    ['Reached', `${closeOut.reachRate.reached} of ${closeOut.reachRate.planned} touchpoints`],
  ];

  return (
    <section style={{ ...CARD, padding: 18 }}>
      <SectionTitle sub={episode.patientLabel}>Close-out</SectionTitle>
      <p style={{ margin: '8px 0 0', fontSize: 15, lineHeight: 1.6 }}>
        Heather found <strong>{closeOut.found}</strong> things, closed{' '}
        <strong>{closeOut.closedByHeather}</strong> herself and{' '}
        <strong>{closeOut.closedWithPatient}</strong> with the patient.{' '}
        <strong>{closeOut.handedOff}</strong> reached a navigator;{' '}
        <strong>{closeOut.stillOpen}</strong> stayed open.
      </p>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
          gap: 10,
          marginTop: 14,
        }}
      >
        <KpiCard
          eyebrow="Episode"
          value={closeOut.found}
          label="Found"
          accent="#4E7BA6"
          icon={<Search size={16} aria-hidden />}
        />
        <KpiCard
          eyebrow="Episode"
          value={closeOut.closedByHeather}
          label="Closed by Heather"
          accent="#4E8C73"
          icon={<CircleCheck size={16} aria-hidden />}
        />
        <KpiCard
          eyebrow="Episode"
          value={closeOut.closedWithPatient}
          label="Closed with patient"
          accent="#4E8C73"
          icon={<Handshake size={16} aria-hidden />}
        />
        <KpiCard
          eyebrow="Episode"
          value={closeOut.handedOff}
          label="Needed a navigator"
          accent="#D2553F"
          icon={<UserRound size={16} aria-hidden />}
        />
        <KpiCard
          eyebrow="Episode"
          value={closeOut.stillOpen}
          label="Still open"
          accent="#B57A43"
          icon={<CircleDashed size={16} aria-hidden />}
        />
      </div>

      <dl
        style={{
          margin: '16px 0 0',
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
          gap: '10px 18px',
        }}
      >
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt className="cc-eyebrow" style={{ fontSize: 10.5 }}>
              {label}
            </dt>
            <dd style={{ margin: '2px 0 0', fontSize: 13.5, lineHeight: 1.5 }}>{value}</dd>
          </div>
        ))}
      </dl>

      {!reconciles && (
        <p style={{ margin: '14px 0 0', fontSize: 12.5, color: '#D2553F' }}>
          These counts do not reconcile: every found item should land in exactly one bucket.
        </p>
      )}
    </section>
  );
}

export default function EpisodePanel({
  episode,
  showCloseOut = true,
}: {
  episode: EpisodeSummary;
  showCloseOut?: boolean;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div
        style={{
          display: 'grid',
          gap: 12,
          gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))',
          alignItems: 'start',
        }}
      >
        {episode.days.map((day) => (
          <DayColumn key={day.day} day={day} />
        ))}
      </div>
      {showCloseOut && <CloseOutCard episode={episode} />}
    </div>
  );
}
