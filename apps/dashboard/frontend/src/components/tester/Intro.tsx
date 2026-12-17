/**
 * Tester workflow (/try): the first screens. Welcome, then "about you"
 * (first name, last name, mobile, role, one consent box), then the case.
 */
import { motion } from 'framer-motion';
import { useState, type FormEvent } from 'react';
import { TesterApiError, testerApi } from '../../lib/tester/api';
import { TESTER_ROLE_OPTIONS, journeyState, stepCopyFor } from '../../lib/tester/flow';
import type { TesterRole, TesterSessionView } from '../../lib/tester/types';
import { cleanFirstName, formatUsPhone, isValidFirstName, isValidUsDigits, normalizeUsDigits, toE164 } from '../../lib/join-flow';
import { CasePicker, useTesterCaseOptions } from './CasePicker';
import { PapersPanel } from './Papers';
import { PastRuns, testedCaseKeys, useTesterRuns } from './PastRuns';
import { C } from './palette';
import { Card, ErrorNote, Eyebrow, JourneyLine, Lead, PrimaryButton, Title } from './ui';

const stagger = { hidden: {}, show: { transition: { staggerChildren: 0.07, delayChildren: 0.12 } } };
const rise = { hidden: { opacity: 0, y: 12 }, show: { opacity: 1, y: 0, transition: { duration: 0.4 } } };

export function WelcomeScreen({ onStart, closedMessage }: { onStart: () => void; closedMessage?: string }) {
  const steps = [
    { n: '1', title: 'Meet your case', text: 'Pick a made-up patient leaving the emergency department or home from a heart failure stay, then skim their discharge papers.' },
    { n: '2', title: 'Take two short calls', text: 'Heather, our AI care companion, calls your phone twice: once at the start, once "two days later".' },
    { n: '3', title: 'Tell us what you think', text: 'A few taps after each call, then read your transcript and grade any line.' },
  ];
  return (
    <motion.div className="flex flex-1 flex-col" variants={stagger} initial="hidden" animate="show">
      <motion.div variants={rise} className="mt-3 flex items-center gap-3">
        <img src="/heather-avatar.png" alt="" className="h-14 w-14 rounded-full" style={{ boxShadow: '0 8px 20px -8px rgba(210,85,63,0.55)' }} />
        <div>
          <Eyebrow color={C.coralDeep}>Tester preview</Eyebrow>
          <div className="text-[14px]" style={{ color: C.body }}>
            About 15 minutes, from your phone
          </div>
        </div>
      </motion.div>
      <motion.div variants={rise}>
        <Title>Help us test Heather</Title>
        <Lead>
          Heather calls patients after an emergency visit or a hospital stay to make sure they understood their instructions and are doing well at home. We would
          love your honest read on how she does.
        </Lead>
      </motion.div>

      <motion.div variants={rise} className="mt-5">
        <Card>
          <ol className="space-y-4">
            {steps.map((step) => (
              <li key={step.n} className="flex gap-3.5">
                <div
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[14px] font-semibold"
                  style={{ background: C.skyTint, color: C.skyDeep }}
                >
                  {step.n}
                </div>
                <div>
                  <div className="text-[15px] font-semibold" style={{ color: C.ink }}>
                    {step.title}
                  </div>
                  <div className="text-[13.5px] leading-[1.55]" style={{ color: C.body }}>
                    {step.text}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        </Card>
      </motion.div>

      <motion.div variants={rise} className="mt-auto pt-6">
        {closedMessage ? (
          <ErrorNote>{closedMessage}</ErrorNote>
        ) : (
          <>
            <PrimaryButton onClick={onStart}>Get started</PrimaryButton>
            <div className="mt-3 text-center text-[12px] leading-[1.5]" style={{ color: C.muted }}>
              No account needed. Everything here is a test with a made-up patient.
            </div>
          </>
        )}
      </motion.div>
    </motion.div>
  );
}

const inputClass =
  'h-[52px] w-full rounded-2xl border bg-white px-4 text-[16px] outline-none transition focus:border-[#4E7BA6] focus:shadow-[0_0_0_4px_rgba(167,207,242,0.45)]';

export function AboutYouScreen({ code, onDone }: { code: string; onDone: (session: TesterSessionView) => void }) {
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [phoneDigits, setPhoneDigits] = useState('');
  const [role, setRole] = useState<TesterRole | null>(null);
  const [consent, setConsent] = useState(false);
  const [website, setWebsite] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [touched, setTouched] = useState(false);
  const caseOptions = useTesterCaseOptions(code);
  const [caseKey, setCaseKey] = useState<string | null>(null);

  const nameOk = isValidFirstName(cleanFirstName(firstName));
  const phoneOk = isValidUsDigits(phoneDigits);
  const ready = nameOk && phoneOk && role !== null && consent && (caseKey !== null || caseOptions === null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!ready || busy || !role) return;
    setBusy(true);
    setError('');
    try {
      const session = await testerApi.signUp({
        code,
        firstName: cleanFirstName(firstName),
        lastName: cleanFirstName(lastName),
        phone: toE164(phoneDigits),
        role,
        caseKey: caseKey ?? '',
        website,
      });
      onDone(session);
    } catch (caught) {
      setError(caught instanceof TesterApiError ? caught.message : 'Something went wrong. Please try again.');
      setBusy(false);
    }
  };

  return (
    <form className="flex flex-1 flex-col" onSubmit={submit} noValidate>
      <Eyebrow>About you</Eyebrow>
      <Title>Who should Heather call?</Title>
      <Lead>She will use your first name on the call, and ring this number when you press start.</Lead>

      <div className="mt-5 space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1.5 block text-[12.5px] font-medium" style={{ color: C.body }}>
              First name
            </span>
            <input
              className={inputClass}
              style={{ borderColor: touched && !nameOk ? C.coral : C.line, color: C.ink }}
              value={firstName}
              onChange={(event) => setFirstName(event.target.value)}
              autoComplete="given-name"
              autoCapitalize="words"
              enterKeyHint="next"
              maxLength={80}
            />
          </label>
          <label className="block">
            <span className="mb-1.5 block text-[12.5px] font-medium" style={{ color: C.body }}>
              Last name
            </span>
            <input
              className={inputClass}
              style={{ borderColor: C.line, color: C.ink }}
              value={lastName}
              onChange={(event) => setLastName(event.target.value)}
              autoComplete="family-name"
              autoCapitalize="words"
              enterKeyHint="next"
              maxLength={80}
            />
          </label>
        </div>

        <label className="block">
          <span className="mb-1.5 block text-[12.5px] font-medium" style={{ color: C.body }}>
            Mobile number (US)
          </span>
          <input
            className={inputClass}
            style={{ borderColor: touched && !phoneOk ? C.coral : C.line, color: C.ink }}
            value={formatUsPhone(phoneDigits)}
            onChange={(event) => setPhoneDigits(normalizeUsDigits(event.target.value))}
            inputMode="tel"
            autoComplete="tel"
            placeholder="(212) 555-0123"
            enterKeyHint="done"
          />
        </label>

        <div>
          <span className="mb-1.5 block text-[12.5px] font-medium" style={{ color: touched && !role ? C.coralDeep : C.body }}>
            Which fits you best?
          </span>
          <div className="grid grid-cols-2 gap-2">
            {TESTER_ROLE_OPTIONS.map((option) => {
              const selected = role === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setRole(option.value)}
                  className="h-11 rounded-2xl text-[14px] font-medium transition active:scale-[0.97]"
                  style={{
                    background: selected ? C.skyTint : '#FFFFFF',
                    color: selected ? '#2F5E8C' : C.body,
                    boxShadow: selected ? `inset 0 0 0 2px ${C.skyDeep}` : `inset 0 0 0 1px ${C.line}`,
                  }}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
        </div>

        {caseOptions ? (
          <div className="rounded-2xl p-3.5" style={{ background: 'rgba(255,255,255,0.7)', boxShadow: `inset 0 0 0 1px ${C.line}` }}>
            <div className="mb-2.5 text-[14px] font-semibold" style={{ color: C.ink }}>
              Your patient
            </div>
            <CasePicker options={caseOptions} value={caseKey} onChange={setCaseKey} />
          </div>
        ) : null}

        {/* Honeypot: hidden from people, filled by bots. */}
        <input
          type="text"
          name="website"
          tabIndex={-1}
          autoComplete="off"
          value={website}
          onChange={(event) => setWebsite(event.target.value)}
          className="absolute -left-[9999px] h-0 w-0 opacity-0"
          aria-hidden
        />

        <label className="flex cursor-pointer items-start gap-3 rounded-2xl p-3.5" style={{ background: 'rgba(255,255,255,0.7)', boxShadow: `inset 0 0 0 1px ${touched && !consent ? C.coral : C.line}` }}>
          <input
            type="checkbox"
            checked={consent}
            onChange={(event) => setConsent(event.target.checked)}
            className="mt-0.5 h-5 w-5 shrink-0 rounded"
            style={{ accentColor: C.coralDeep }}
          />
          <span className="text-[12.5px] leading-[1.55]" style={{ color: C.body }}>
            I agree to get two automated AI calls from MedComm at this number for this test. The calls are recorded and reviewed to improve Heather. This is a
            test with a made-up patient, not medical advice, so I will not share my real health details.
          </span>
        </label>
      </div>

      <ErrorNote>{error}</ErrorNote>

      <div className="mt-auto pt-6">
        <PrimaryButton type="submit" busy={busy} disabled={touched && !ready}>
          Continue
        </PrimaryButton>
      </div>
    </form>
  );
}

/**
 * Dec 7, 2026: every run starts here, so the tester picks (or changes) the
 * patient here, before the first call. A returning browser skips the sign-up
 * form, so this is the one place every run is sure to pass through.
 */
function ChangeCaseCard({
  session,
  onSession,
  tested,
}: {
  session: TesterSessionView;
  onSession: (session: TesterSessionView) => void;
  tested: string[];
}) {
  const options = useTesterCaseOptions();
  const [picked, setPicked] = useState<string>(session.case.key);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!options) return null;
  const changed = picked !== session.case.key;

  const apply = async () => {
    if (!changed || busy) return;
    setBusy(true);
    setError('');
    try {
      onSession(await testerApi.changeCase(picked));
    } catch (caught) {
      setError(caught instanceof TesterApiError ? caught.message : 'Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="mt-4">
      <div className="mb-1 text-[15px] font-semibold" style={{ color: C.ink }}>
        Your patient
      </div>
      <div className="mb-3 text-[13px] leading-[1.55]" style={{ color: C.muted }}>
        Pick the case you want to play. You can change it until you start the first call.
      </div>
      <CasePicker key={session.case.key} options={options} value={session.case.key} onChange={setPicked} tested={tested} />
      {changed ? (
        <div className="mt-4">
          <PrimaryButton onClick={() => void apply()} busy={busy}>
            Use this patient
          </PrimaryButton>
        </div>
      ) : null}
      <ErrorNote>{error}</ErrorNote>
    </Card>
  );
}

/** The case: pick the patient, who you are, the journey line (tap a node to see that call), and the papers. */
export function CaseScreen({
  session,
  onReady,
  onSession,
}: {
  session: TesterSessionView;
  onReady: () => void;
  onSession: (session: TesterSessionView) => void;
}) {
  const [node, setNode] = useState<1 | 2>(1);
  const journey = journeyState(session.stage);
  const copy = stepCopyFor(node === 1 ? 'teach_back' : 'follow_up', session.case.program);
  const hf = session.case.program === 'hf';
  const canChangeCase = session.stage === 'case' && !session.steps.teach_back.current;
  const runs = useTesterRuns(session.id, session.stage);

  return (
    <div className="flex flex-1 flex-col">
      <Eyebrow>
        {hf ? `Your case: ${session.case.conditionLabel}` : `Your case: ${session.case.conditionLabel}, ${session.case.qualityLabel.toLowerCase()} papers`}
      </Eyebrow>
      <Title>{hf ? `${session.firstName}, you are home from the hospital` : `${session.firstName}, you are about to go home`}</Title>
      <Lead>{session.case.summary.story}</Lead>

      {canChangeCase ? <ChangeCaseCard session={session} onSession={onSession} tested={testedCaseKeys(runs)} /> : null}
      {canChangeCase ? <PastRuns runs={runs} /> : null}

      <Card className="mt-5">
        <JourneyLine first={journey.first} second={journey.second} fill={journey.fill} selected={node} onSelect={setNode} program={session.case.program} />
        <motion.div
          key={node}
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25 }}
          className="mt-3 rounded-2xl px-4 py-3"
          style={{ background: '#F4F7FB' }}
        >
          <div className="text-[13.5px] font-semibold" style={{ color: C.ink }}>
            {copy.title}
          </div>
          <div className="mt-0.5 text-[13px] leading-[1.55]" style={{ color: C.body }}>
            {copy.lead}
          </div>
          {node === 2 ? (
            <div className="mt-1.5 text-[12.5px] font-medium" style={{ color: C.sand }}>
              Unlocks after the first call.
            </div>
          ) : null}
        </motion.div>
      </Card>

      <Card className="mt-4">
        <div className="mb-3 text-[15px] font-semibold" style={{ color: C.ink }}>
          Your discharge papers
        </div>
        <PapersPanel testerCase={session.case} />
      </Card>

      <div className="sticky bottom-0 -mx-5 mt-5 px-5 pb-1 pt-4" style={{ background: 'linear-gradient(180deg, rgba(255,255,255,0) 0%, rgba(246,236,236,0.92) 40%)' }}>
        <PrimaryButton onClick={onReady}>I have skimmed my papers</PrimaryButton>
      </div>
    </div>
  );
}
