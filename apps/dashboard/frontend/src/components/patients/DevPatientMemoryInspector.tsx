import {
  AlertCircle,
  BookOpenText,
  ChevronDown,
  ClipboardList,
  ExternalLink,
  Layers3,
  Stethoscope,
} from 'lucide-react';
import type {
  PatientConversationLoop,
  PatientMemoryEvent,
  PatientMemoryTopic,
  PatientMemoryTopicSummary,
} from '../../api';
import type { ClinicalConcern } from '../../types/clinicalConcerns';

const TOPIC_ORDER: PatientMemoryTopic[] = [
  'symptoms',
  'weight',
  'medications',
  'diet',
  'activity',
  'sdoh',
  'caregiver',
  'communication',
  'goals',
  'scheduling',
  'other',
];

const TOPIC_LABELS: Record<PatientMemoryTopic, string> = {
  medications: 'Medications',
  weight: 'Weight',
  symptoms: 'Symptoms',
  diet: 'Diet & fluids',
  activity: 'Activity',
  sdoh: 'Social needs',
  caregiver: 'Caregiver & support',
  communication: 'Communication',
  goals: 'Goals',
  scheduling: 'Scheduling',
  other: 'Other',
};

function formatDate(value?: string | null): string {
  if (!value) return 'Date not recorded';
  return new Date(value).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function readable(value: string): string {
  return value.replaceAll('_', ' ');
}

function Badge({
  children,
  tone = 'neutral',
}: {
  children: React.ReactNode;
  tone?: 'neutral' | 'sky' | 'lavender' | 'warm' | 'active';
}) {
  const colors = {
    neutral: { background: 'var(--cc-paper-2)', color: 'var(--cc-ink-soft)' },
    sky: { background: 'rgba(167,207,242,0.30)', color: 'var(--cc-sky-deep)' },
    lavender: { background: 'rgba(187,186,217,0.28)', color: 'var(--cc-lavender-deep)' },
    warm: { background: 'var(--cc-amber-bg)', color: 'var(--cc-amber)' },
    active: { background: 'var(--cc-green-bg)', color: 'var(--cc-green)' },
  }[tone];
  return (
    <span className="rounded-full px-2.5 py-1 text-xs font-semibold capitalize" style={colors}>
      {children}
    </span>
  );
}

function EmptyState({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-xl border border-dashed px-4 py-5 text-sm" style={{ borderColor: 'var(--cc-line)', color: 'var(--cc-ink-soft)' }}>
      {children}
    </p>
  );
}

function FactList({ label, items }: { label: string; items?: string[] }) {
  if (!items?.length) return null;
  return (
    <div>
      <div className="mb-1.5 text-xs font-bold uppercase tracking-[0.12em]" style={{ color: 'var(--cc-ink-soft)' }}>
        {label}
      </div>
      <ul className="space-y-1.5">
        {items.map((item, index) => (
          <li key={`${item}-${index}`} className="flex gap-2 text-sm leading-6" style={{ color: 'var(--cc-ink-soft)' }}>
            <span className="mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: 'var(--cc-sky-deep)' }} />
            <span>{item}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function MemoryLine({ event, newSourceTranscriptId }: { event: PatientMemoryEvent; newSourceTranscriptId?: string | null }) {
  const isActive = event.status === 'active';
  const isNew = Boolean(newSourceTranscriptId && event.sourceTranscriptId === newSourceTranscriptId);
  const importanceTone = event.importance === 'critical' || event.importance === 'high' ? 'warm' : 'neutral';
  return (
    <li
      className="rounded-xl border p-3.5"
      style={{
        borderColor: isNew ? 'var(--cc-sky-deep)' : 'var(--cc-line)',
        background: isNew ? 'rgba(167,207,242,0.18)' : (isActive ? 'var(--cc-card)' : 'var(--cc-paper-2)'),
        opacity: isActive ? 1 : 0.78,
      }}
    >
      <div className="flex items-start gap-3">
        <span
          className="mt-2 h-2 w-2 shrink-0 rounded-full"
          style={{ background: isActive ? 'var(--cc-sky-deep)' : 'var(--cc-ink-faint)' }}
        />
        <div className="min-w-0 flex-1">
          <p className="text-sm leading-6" style={{ color: 'var(--cc-ink)' }}>
            {event.summary}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Badge tone={isActive ? 'active' : 'neutral'}>{event.status}</Badge>
            <Badge tone="lavender">{readable(event.memoryType)}</Badge>
            <Badge tone={importanceTone}>{event.importance}</Badge>
            {isNew && <Badge tone="sky">New in this call</Badge>}
            <span className="ml-1 text-xs" style={{ color: 'var(--cc-ink-soft)' }}>
              {formatDate(event.observedAt)} · {readable(event.source)}
            </span>
          </div>
          {event.evidence?.length > 0 && (
            <details className="group mt-2.5">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-semibold" style={{ color: 'var(--cc-sky-deep)' }}>
                <ExternalLink size={12} />
                {event.evidence.length} evidence {event.evidence.length === 1 ? 'line' : 'lines'}
                <ChevronDown size={12} className="transition-transform group-open:rotate-180" />
              </summary>
              <div className="mt-2 space-y-2 border-l-2 pl-3" style={{ borderColor: 'var(--cc-line)' }}>
                {event.evidence.map((evidence, index) => (
                  <div key={`${event.id}-evidence-${index}`}>
                    <p className="text-xs italic leading-5" style={{ color: 'var(--cc-ink-soft)' }}>
                      “{evidence.quote}”
                    </p>
                    <p className="mt-0.5 text-xs uppercase tracking-wide" style={{ color: 'var(--cc-ink-soft)' }}>
                      {readable(evidence.sourceType)}{evidence.role ? ` · ${evidence.role}` : ''}
                    </p>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      </div>
    </li>
  );
}

function TopicCard({
  topic,
  summary,
  events,
  newSourceTranscriptId,
}: {
  topic: PatientMemoryTopic;
  summary?: PatientMemoryTopicSummary;
  events: PatientMemoryEvent[];
  newSourceTranscriptId?: string | null;
}) {
  const activeCount = events.filter((event) => event.status === 'active').length;
  const historicalCount = events.length - activeCount;
  const keyFacts = summary?.keyFacts?.map((fact) => `${fact.label}: ${fact.value}`);
  const defaultOpen = topic === 'symptoms' || topic === 'weight' || events.length <= 4;

  return (
    <details
      open={defaultOpen}
      className="group overflow-hidden rounded-2xl border"
      style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)' }}
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3.5">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl" style={{ background: 'rgba(167,207,242,0.25)', color: 'var(--cc-sky-deep)' }}>
            <Layers3 size={17} />
          </span>
          <div className="min-w-0">
            <h5 className="font-semibold" style={{ color: 'var(--cc-ink)' }}>{TOPIC_LABELS[topic]}</h5>
            <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>
              {activeCount} active {activeCount === 1 ? 'line' : 'lines'}
              {historicalCount > 0 ? ` · ${historicalCount} historical` : ''}
              {summary ? ` · summary updated ${formatDate(summary.updatedAt)}` : ' · no topic summary'}
            </p>
          </div>
        </div>
        <ChevronDown size={17} className="shrink-0 transition-transform group-open:rotate-180" style={{ color: 'var(--cc-ink-faint)' }} />
      </summary>

      <div className="border-t p-4" style={{ borderColor: 'var(--cc-line)' }}>
        <div className="grid gap-4 xl:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
          <div className="rounded-xl p-4" style={{ background: 'rgba(187,186,217,0.16)', border: '1px solid rgba(111,110,168,0.16)' }}>
            <div className="mb-2 flex items-center gap-2">
              <BookOpenText size={15} style={{ color: 'var(--cc-lavender-deep)' }} />
              <h6 className="text-xs font-bold uppercase tracking-[0.12em]" style={{ color: 'var(--cc-lavender-deep)' }}>
                Derived topic summary
              </h6>
            </div>
            {summary ? (
              <div className="space-y-3.5">
                <p className="text-sm leading-6" style={{ color: 'var(--cc-ink)' }}>{summary.currentSummary}</p>
                <FactList label="Key facts" items={keyFacts} />
                <FactList label="Baselines" items={summary.currentBaselines} />
                <FactList label="Active barriers" items={summary.activeBarriers} />
                <FactList label="Preferences" items={summary.preferences} />
                <FactList label="Relevant history" items={summary.relevantHistory} />
              </div>
            ) : (
              <p className="text-sm" style={{ color: 'var(--cc-ink-soft)' }}>No derived summary exists for this topic.</p>
            )}
          </div>

          <div>
            <div className="mb-2 flex items-center justify-between gap-3">
              <h6 className="text-xs font-bold uppercase tracking-[0.12em]" style={{ color: 'var(--cc-ink-soft)' }}>
                Extracted memory lines
              </h6>
              <span className="text-xs" style={{ color: 'var(--cc-ink-soft)' }}>Newest first</span>
            </div>
            {events.length > 0 ? (
              <ul className="space-y-2">
                {events.map((event) => <MemoryLine key={event.id} event={event} newSourceTranscriptId={newSourceTranscriptId} />)}
              </ul>
            ) : (
              <EmptyState>No underlying memory lines were returned for this topic.</EmptyState>
            )}
          </div>
        </div>
      </div>
    </details>
  );
}

export default function DevPatientMemoryInspector({
  topicStates,
  memoryEvents,
  loops,
  concerns,
  agendaPreview,
  newSourceTranscriptId,
}: {
  topicStates: PatientMemoryTopicSummary[];
  memoryEvents: PatientMemoryEvent[];
  loops: PatientConversationLoop[];
  concerns: ClinicalConcern[];
  agendaPreview?: string;
  newSourceTranscriptId?: string | null;
}) {
  const topics = TOPIC_ORDER.filter((topic) =>
    topicStates.some((state) => state.topic === topic) || memoryEvents.some((event) => event.topic === topic)
  );
  const activeMemories = memoryEvents.filter((event) => event.status === 'active').length;
  const activeConcerns = concerns.filter((concern) => concern.status !== 'resolved');

  return (
    <div className="mt-6 space-y-5">
      <section>
        <div className="mb-3 flex items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl" style={{ background: 'rgba(187,186,217,0.28)', color: 'var(--cc-lavender-deep)' }}>
            <BookOpenText size={18} />
          </span>
          <div>
            <h4 className="cc-display" style={{ fontSize: 18, fontWeight: 600 }}>Patient memory audit</h4>
            <p className="mt-0.5 text-sm leading-5" style={{ color: 'var(--cc-ink-soft)' }}>
              Compare the compact topic summary with every extracted memory line and its source evidence.
            </p>
          </div>
        </div>

        <div className="mb-4 grid gap-2 sm:grid-cols-3">
          {[
            { label: 'Active memory lines', value: activeMemories, hint: `${memoryEvents.length - activeMemories} historical` },
            { label: 'Topic summaries', value: topicStates.length, hint: `${topics.length} topics represented` },
            { label: 'Open loops', value: loops.length, hint: `${activeConcerns.length} active concerns` },
          ].map((item) => (
            <div key={item.label} className="rounded-xl border px-4 py-3" style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-paper-2)' }}>
              <div className="text-2xl font-semibold" style={{ color: 'var(--cc-ink)' }}>{item.value}</div>
              <div className="text-xs font-semibold" style={{ color: 'var(--cc-ink-soft)' }}>{item.label}</div>
              <div className="mt-0.5 text-xs" style={{ color: 'var(--cc-ink-soft)' }}>{item.hint}</div>
            </div>
          ))}
        </div>

        <div className="space-y-3">
          {topics.map((topic) => (
            <TopicCard
              key={topic}
              topic={topic}
              summary={topicStates.find((state) => state.topic === topic)}
              events={memoryEvents.filter((event) => event.topic === topic)}
              newSourceTranscriptId={newSourceTranscriptId}
            />
          ))}
          {topics.length === 0 && <EmptyState>No patient memory has been extracted yet.</EmptyState>}
        </div>
      </section>

      <div className="grid gap-5 xl:grid-cols-2">
        <section className="rounded-2xl border p-4" style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)' }}>
          <div className="mb-3 flex items-center gap-2">
            <ClipboardList size={17} style={{ color: 'var(--cc-sky-deep)' }} />
            <div>
              <h4 className="text-base font-semibold" style={{ color: 'var(--cc-slate)' }}>Open loops</h4>
              <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>Items Heather should return to in a future conversation.</p>
            </div>
          </div>
          {loops.length > 0 ? (
            <div className="space-y-2">
              {loops.map((loop) => (
                <div key={loop.id} className="rounded-xl border p-3" style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-paper-2)' }}>
                  <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                    <Badge tone="sky">{TOPIC_LABELS[loop.topic]}</Badge>
                    <Badge tone={loop.priority === 'high' ? 'warm' : 'neutral'}>{loop.priority}</Badge>
                    <span className="text-xs" style={{ color: 'var(--cc-ink-soft)' }}>{loop.cadence ? readable(loop.cadence) : ''}</span>
                  </div>
                  <p className="text-sm font-semibold leading-5" style={{ color: 'var(--cc-ink)' }}>{loop.promptIntent}</p>
                  <p className="mt-1 text-[13px] leading-5" style={{ color: 'var(--cc-ink-soft)' }}>{loop.reason}</p>
                  <p className="mt-1.5 text-xs" style={{ color: 'var(--cc-ink-soft)' }}>Due {formatDate(loop.dueAt)}</p>
                </div>
              ))}
            </div>
          ) : <EmptyState>No active loops.</EmptyState>}
        </section>

        <section className="rounded-2xl border p-4" style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-card)' }}>
          <div className="mb-3 flex items-center gap-2">
            <Stethoscope size={17} style={{ color: 'var(--cc-coral)' }} />
            <div>
              <h4 className="text-base font-semibold" style={{ color: 'var(--cc-slate)' }}>Clinical concern baseline</h4>
              <p className="text-[13px]" style={{ color: 'var(--cc-ink-soft)' }}>Longitudinal concern state and the observations behind it.</p>
            </div>
          </div>
          {concerns.length > 0 ? (
            <div className="space-y-2">
              {concerns.map((concern) => (
                <details key={concern.id} open={concern.status !== 'resolved'} className="group rounded-xl border p-3" style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-paper-2)' }}>
                  <summary className="flex cursor-pointer list-none items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-semibold" style={{ color: 'var(--cc-ink)' }}>{concern.title}</span>
                        <Badge tone={concern.currentSeverity === 'urgent' || concern.currentSeverity === 'emergency' ? 'warm' : 'neutral'}>{concern.currentSeverity}</Badge>
                        <Badge tone={concern.status === 'resolved' ? 'neutral' : 'active'}>{concern.status}</Badge>
                      </div>
                      <p className="mt-1.5 text-[13px] leading-5" style={{ color: 'var(--cc-ink-soft)' }}>{concern.currentSummary}</p>
                    </div>
                    <ChevronDown size={15} className="mt-1 shrink-0 transition-transform group-open:rotate-180" style={{ color: 'var(--cc-ink-faint)' }} />
                  </summary>
                  <div className="mt-3 border-t pt-3" style={{ borderColor: 'var(--cc-line)' }}>
                    <div className="rounded-lg px-3 py-2" style={{ background: 'var(--cc-card)' }}>
                      <div className="text-xs font-bold uppercase tracking-[0.12em]" style={{ color: 'var(--cc-ink-soft)' }}>Baseline</div>
                      <p className="mt-1 text-[13px] leading-5" style={{ color: 'var(--cc-ink)' }}>{concern.baselineSummary || 'No baseline recorded.'}</p>
                    </div>
                    <div className="mt-2 space-y-2">
                      {concern.observations.map((observation) => (
                        <div key={observation.id} className="flex gap-2 text-[13px] leading-5" style={{ color: 'var(--cc-ink-soft)' }}>
                          <AlertCircle size={13} className="mt-1 shrink-0" style={{ color: 'var(--cc-ink-faint)' }} />
                          <div>
                            <span className="font-semibold capitalize">{observation.trajectory}</span>: {observation.summary}
                            <div className="text-xs" style={{ color: 'var(--cc-ink-soft)' }}>{formatDate(observation.observedAt)} · {readable(observation.source)}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </details>
              ))}
            </div>
          ) : <EmptyState>No clinical concerns recorded.</EmptyState>}
        </section>
      </div>

      <details className="group rounded-xl border" style={{ borderColor: 'var(--cc-line)' }}>
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-sm font-semibold">
          Raw next-call agenda context
          <ChevronDown size={15} className="transition-transform group-open:rotate-180" style={{ color: 'var(--cc-ink-faint)' }} />
        </summary>
        <pre className="max-h-80 overflow-auto border-t p-4 text-[13px] leading-5" style={{ borderColor: 'var(--cc-line)', background: 'var(--cc-paper-2)', whiteSpace: 'pre-wrap', color: 'var(--cc-ink-soft)' }}>
          {agendaPreview || 'No agenda preview.'}
        </pre>
      </details>
    </div>
  );
}
