import { Bell, Check, MessageSquare, Phone, Search, Sparkles, User } from 'lucide-react';
import { C } from './theme';

/**
 * A coded mock of the Clinician Dashboard, following the real one
 * (components/command-center): the greeting, the active patient with
 * Heather's summary on the left, and the ranked patient queue on the right.
 * Fictional patients, brand status colors, a pill for status and one
 * neutral Sky outline for the selected card.
 */

type Status = 'High' | 'Watch';

const STATUS_STYLE: Record<Status, { fg: string; bg: string }> = {
  High: { fg: C.coralDeep, bg: C.coralBg },
  Watch: { fg: C.sand, bg: C.sandBg },
};

const QUEUE: Array<{ name: string; status: Status }> = [
  { name: 'Rosa T.', status: 'High' },
  { name: 'Elena R.', status: 'High' },
  { name: 'James O.', status: 'High' },
  { name: 'Priya S.', status: 'Watch' },
  { name: 'Hank B.', status: 'Watch' },
  { name: 'Gloria A.', status: 'Watch' },
  { name: 'Kofi A.', status: 'Watch' },
  { name: 'Tilly A.', status: 'Watch' },
  { name: 'Aisha B.', status: 'Watch' },
];

const SUMMARY = [
  'Swelling is worse since last night.',
  'Follow-up questions asked. Short summary sent to the care team.',
  'Orthopedics visit is Friday at 10:40. Her daughter is driving.',
];

const SLATE = '#1f2b37';

function PanelLabel({ children }: { children: string }) {
  return (
    <span
      className="absolute -top-3 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-full border bg-white px-3.5 py-1 text-[11px] font-semibold"
      style={{ borderColor: C.line, color: C.ink }}
    >
      {children}
    </span>
  );
}

export default function DashboardMock() {
  return (
    <figure className="m-0">
      <div
        className="overflow-hidden rounded-[28px] border bg-white landing-paper-shadow-lg"
        style={{ borderColor: C.line }}
        role="img"
        aria-label="Illustration of the Clinician Dashboard. The greeting reads: Good afternoon. 21 patients need you first. On the left is the active patient with a summary written by Heather. On the right is the patient queue, with the patients who need a person ranked at the top."
      >
        <div aria-hidden="true">
          {/* top bar */}
          <div className="flex items-center justify-between px-4 py-3 sm:px-7" style={{ background: SLATE }}>
            <div className="flex items-center gap-5">
              <img src="/brand/medcomm-horizontal.svg" alt="" className="h-[20px] w-auto" />
              <span className="hidden border-b-2 pb-0.5 text-[12px] font-semibold text-white sm:inline" style={{ borderColor: C.coral }}>
                My Patients
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-white/10 text-white">
                <Bell size={13} />
              </span>
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-white/10 text-white">
                <User size={13} />
              </span>
            </div>
          </div>
          <div className="flex gap-6 border-b px-4 py-2.5 text-[12px] sm:px-7" style={{ borderColor: C.line, color: C.grayFaint }}>
            <span className="font-semibold" style={{ color: C.ink }}>
              Clinician Dashboard
            </span>
            <span>Enroll</span>
            <span className="hidden sm:inline">Population</span>
          </div>

          <div className="px-4 pb-6 pt-6 sm:px-7 sm:pb-8 sm:pt-7" style={{ background: 'linear-gradient(180deg, #FFFFFF 0%, #F6FAFE 100%)' }}>
            <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.14em]" style={{ color: C.grayFaint }}>
              Care team · Clinician Dashboard
            </p>
            <p className="text-[22px] font-semibold leading-[1.2] tracking-[-0.02em] sm:text-[30px]" style={{ color: C.ink }}>
              Good afternoon. <span style={{ color: C.coralDeep }}>21 patients need you first.</span>
            </p>

            <div className="mt-9 grid grid-cols-1 gap-8 lg:grid-cols-[.88fr_1.12fr] lg:gap-6">
              {/* active patient */}
              <div className="relative min-w-0 rounded-3xl border bg-white p-4 pt-6 sm:p-5 sm:pt-7" style={{ borderColor: C.line }}>
                <PanelLabel>Active patient</PanelLabel>
                <div className="flex items-center gap-3 rounded-2xl p-3.5" style={{ background: C.coralBg }}>
                  <span
                    className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-white text-[12px] font-semibold"
                    style={{ color: C.coralDeep }}
                  >
                    RT
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[15px] font-semibold leading-tight" style={{ color: C.ink }}>
                      Rosa T.
                    </span>
                    <span className="block text-[11.5px]" style={{ color: C.gray }}>
                      Day 3 · ankle injury
                    </span>
                  </span>
                  <span className="rounded-full bg-white px-2.5 py-1 text-[11px] font-semibold" style={{ color: C.coralDeep }}>
                    High
                  </span>
                </div>
                <div className="mt-3 grid grid-cols-3 gap-2 text-[12px] font-semibold" style={{ color: C.ink }}>
                  {[
                    { label: 'Profile', icon: User },
                    { label: 'Call', icon: Phone },
                    { label: 'Text', icon: MessageSquare },
                  ].map((action) => (
                    <span key={action.label} className="flex items-center justify-center gap-1.5 rounded-xl border py-2" style={{ borderColor: C.line }}>
                      <action.icon size={13} />
                      {action.label}
                    </span>
                  ))}
                </div>
                <div className="mt-3 rounded-2xl border p-3.5" style={{ borderColor: C.line }}>
                  <p className="mb-2.5 flex items-center gap-2 text-[12.5px] font-semibold" style={{ color: C.ink }}>
                    <span className="flex h-6 w-6 items-center justify-center rounded-lg" style={{ background: '#EDEDF6', color: '#6F6EA8' }}>
                      <Sparkles size={12} />
                    </span>
                    Heather&rsquo;s summary
                  </p>
                  <ul className="flex flex-col gap-2">
                    {SUMMARY.map((line) => (
                      <li key={line} className="flex items-start gap-2 text-[12.5px] leading-[1.45]" style={{ color: C.gray }}>
                        <span className="mt-[7px] h-1 w-1 flex-shrink-0 rounded-full" style={{ background: C.grayFaint }} />
                        {line}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>

              {/* patient queue */}
              <div className="relative min-w-0 rounded-3xl border bg-white p-4 pt-6 sm:p-5 sm:pt-7" style={{ borderColor: C.line }}>
                <PanelLabel>Patient queue</PanelLabel>
                <div className="mb-3 flex items-center gap-2">
                  <span className="flex min-w-0 flex-1 items-center gap-2 rounded-full border px-3 py-1.5 text-[11.5px]" style={{ borderColor: C.line, color: C.grayFaint }}>
                    <Search size={12} />
                    Search patients
                  </span>
                  <span className="whitespace-nowrap rounded-full px-2.5 py-1.5 text-[11px] font-semibold" style={{ background: C.ink, color: '#FFFFFF' }}>
                    Needs you
                  </span>
                  <span className="hidden rounded-full px-2.5 py-1.5 text-[11px] font-semibold sm:inline" style={{ background: C.sageBg, color: C.sage }}>
                    Stable
                  </span>
                </div>
                <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  {QUEUE.map((patient, index) => (
                    <li
                      key={patient.name}
                      className={`rounded-xl border bg-white px-3 py-2.5 ${index === QUEUE.length - 1 ? 'hidden sm:block' : ''}`}
                      style={{
                        borderColor: index === 0 ? C.sky : C.line,
                        boxShadow: index === 0 ? `0 0 0 1px ${C.sky}` : undefined,
                      }}
                    >
                      <span className="flex items-center gap-1.5 text-[10px] font-semibold" style={{ color: C.grayFaint }}>
                        #{index + 1}
                        <span className="rounded-full px-1.5 py-px" style={{ background: STATUS_STYLE[patient.status].bg, color: STATUS_STYLE[patient.status].fg }}>
                          {patient.status}
                        </span>
                      </span>
                      <span className="mt-1 block truncate text-[12.5px] font-semibold" style={{ color: C.ink }}>
                        {patient.name}
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="mt-3 flex items-center gap-2 rounded-xl px-3 py-2.5 text-[12px]" style={{ background: '#F7FAF8', color: C.gray }}>
                  <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full" style={{ background: C.sageBg, color: C.sage }}>
                    <Check size={11} strokeWidth={2.8} />
                  </span>
                  <span>
                    <strong className="font-semibold" style={{ color: C.ink }}>
                      391 more patients
                    </strong>{' '}
                    are being followed by Heather. No action needed.
                  </span>
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </figure>
  );
}
