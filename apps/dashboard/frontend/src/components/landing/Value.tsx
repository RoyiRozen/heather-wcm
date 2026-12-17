import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, animate, motion, useInView } from 'framer-motion';
import {
  ArrowRight,
  Banknote,
  Building2,
  Check,
  HeartPulse,
  Hospital,
  Stethoscope,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { C, FONT_SERIF, TINT, WASH_SOFT, scrollToId } from './theme';
import { Container, CtaButton, Eyebrow, H2, SlideIn } from './ui';
import { useMotionReady } from './scroll';

/* ───────────────────────── what a health system could gain ───────────────────────── */

type GainCard = {
  label: string;
  icon: LucideIcon;
  value: string;
  caption: string;
  body: string;
  sub?: Array<{ value: string; line: string }>;
  tone: 'dark' | 'sky' | 'peach';
};

// A model, not results. Each value is printed exactly as written here.
const GAINS: GainCard[] = [
  {
    label: 'Health system',
    icon: Building2,
    value: '~$11M',
    caption: 'in new revenue a year',
    body: 'In-network follow-up, plus the TCM and CCM codes your team is not capturing today.',
    sub: [
      { value: '~$7.5M', line: 'from in-network follow-up (+20 points)' },
      { value: '~$3.4M', line: 'from TCM and CCM codes' },
    ],
    tone: 'dark',
  },
  {
    label: 'At-risk patients',
    icon: HeartPulse,
    value: '~$6.4M',
    caption: 'saved on the overall cost of care a year',
    body: 'For your at-risk patients, assumed to be 20% of the ER patients you follow. The real share is likely higher.',
    sub: [
      { value: '15,000', line: 'at-risk patients (20% of 75,000)' },
      { value: '~$430', line: 'saved per at-risk patient' },
    ],
    tone: 'sky',
  },
  {
    label: 'Care team',
    icon: Users,
    value: 'Every patient',
    caption: 'followed after the ER, without more staff',
    body: 'Heather does the calls, texts and scheduling. Your nurses take the patients who need a person.',
    tone: 'peach',
  },
];

const TONE: Record<GainCard['tone'], { bg: string; fg: string; soft: string; number: string; line: string; tile: string }> = {
  dark: { bg: '#1f2b37', fg: '#FFFFFF', soft: 'rgba(255,255,255,.8)', number: C.sky, line: 'rgba(255,255,255,.18)', tile: 'rgba(255,255,255,.1)' },
  sky: { bg: '#E3EFFA', fg: C.ink, soft: C.gray, number: '#3F6589', line: 'rgba(63,101,137,.22)', tile: 'rgba(63,101,137,.12)' },
  peach: { bg: '#FBE7E0', fg: C.ink, soft: C.gray, number: C.coralDeep, line: 'rgba(210,85,63,.2)', tile: 'rgba(210,85,63,.1)' },
};

export function Outcomes() {
  return (
    <section id="outcomes" className="scroll-mt-16 overflow-x-clip border-t py-20 md:py-28" style={{ borderColor: C.line }}>
      <Container>
        <SlideIn from="below" className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <Eyebrow>Outcomes</Eyebrow>
            <H2>What a health system could gain.</H2>
          </div>
          <CtaButton className="self-start lg:self-auto" />
        </SlideIn>

        <div className="mt-10 grid gap-5 md:mt-14 lg:grid-cols-3">
          {GAINS.map((card, index) => {
            const tone = TONE[card.tone];
            return (
              <SlideIn
                key={card.label}
                from="below"
                delay={index * 0.12}
                className="flex min-h-[460px] flex-col rounded-[32px] p-7 sm:p-9"
                style={{ background: tone.bg, color: tone.fg }}
              >
                <p className="flex items-center gap-3 text-[16px] font-medium">
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl" style={{ background: tone.tile }}>
                    <card.icon size={18} strokeWidth={1.9} aria-hidden="true" />
                  </span>
                  {card.label}
                </p>
                <p
                  className="mt-10 font-semibold leading-none tracking-[-0.02em]"
                  style={{ color: tone.number, fontFamily: FONT_SERIF, fontSize: card.value.length > 8 ? 54 : card.value.length > 6 ? 72 : 84 }}
                >
                  {card.value}
                </p>
                <p className="mt-4 text-[19px] font-medium leading-[1.35]">{card.caption}</p>
                <p className="mt-6 text-[19px] leading-[1.45]" style={{ color: tone.soft, fontFamily: FONT_SERIF }}>
                  {card.body}
                </p>
                <div className="mt-auto pt-8">
                  <div className="border-t pt-6" style={{ borderColor: tone.line }}>
                    {card.sub ? (
                      <dl className={`grid gap-6 ${card.sub.length > 1 ? 'grid-cols-2' : ''}`}>
                        {card.sub.map((item) => (
                          <div key={item.value} className="flex flex-col-reverse justify-end">
                            <dt className="mt-1.5 text-[14px] leading-[1.35]" style={{ color: tone.soft }}>
                              {item.line}
                            </dt>
                            <dd className="text-[32px] font-semibold leading-none" style={{ fontFamily: FONT_SERIF }}>
                              {item.value}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    ) : (
                      <button
                        type="button"
                        onClick={() => scrollToId('how-it-works')}
                        className="group inline-flex items-center gap-2 text-[16px] font-semibold"
                      >
                        See how it works
                        <ArrowRight size={17} className="transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              </SlideIn>
            );
          })}
        </div>
        <p className="mt-6 text-[13px]" style={{ color: C.grayFaint }}>
          Estimates for a health system of 6 to 9 hospitals following about 75,000 ER patients a year. At-risk patients are assumed to be 20% of them. Results will vary.
        </p>
      </Container>
    </section>
  );
}

/* ─────────────────────────────── the people you serve ─────────────────────────────── */

type Audience = {
  id: string;
  tab: string;
  icon: LucideIcon;
  title: string;
  line: string;
  body: string;
  photo: { src: string; alt: string; position: string };
  card: { title: string; line: string };
};


const AUDIENCES: Audience[] = [
  {
    id: 'ed',
    tab: 'Emergency department',
    icon: Hospital,
    title: 'Emergency department leaders',
    line: 'Fewer patients come back because nobody followed up.',
    body: 'Heather follows every patient you send home, and brings your team in early when something is wrong.',
    photo: { src: '/landing-page/audience-ed.webp', alt: 'Paramedics rushing a patient on a stretcher to the emergency department', position: '50% 45%' },
    card: { title: 'Care team alerted', line: 'A nurse called the same day' },
  },
  {
    id: 'care',
    tab: 'Care management',
    icon: Stethoscope,
    title: 'Care management',
    line: 'Your nurses spend their time where a person is needed.',
    body: 'Heather does the calls, texts and scheduling. Your team opens one list, with who needs them first at the top.',
    photo: { src: '/landing-page/audience-care.webp', alt: 'A care management team making phone calls with headsets', position: '50% 40%' },
    card: { title: 'Plan understood', line: 'Said back in her own words' },
  },
  {
    id: 'ambulatory',
    tab: 'Strategy and ambulatory',
    icon: HeartPulse,
    title: 'Strategy and ambulatory',
    line: 'Referrals from your ER become visits in your clinics.',
    body: 'Heather calls the clinic, finds a time that works, and confirms the visit happened.',
    photo: { src: '/landing-page/audience-strategy.webp', alt: 'Executives and leadership in a bright conference room, one presenting to the team', position: '50% 40%' },
    card: { title: 'Visit booked, in network', line: 'Friday at 10:40' },
  },
  {
    id: 'finance',
    tab: 'Finance',
    icon: Banknote,
    title: 'Finance',
    line: 'Follow-up that shows up as revenue.',
    body: 'A 20-point lift in in-network follow-up is about $7.5M a year for a system of 6 to 9 hospitals, by our estimate.',
    photo: { src: '/landing-page/audience-finance.webp', alt: 'Finance executives and leadership reviewing reports in a boardroom', position: '50% 40%' },
    card: { title: 'Loop closed', line: 'Visit attended and confirmed' },
  },
];

export function Audiences() {
  const [active, setActive] = useState(0);
  const ready = useMotionReady();
  const current = AUDIENCES[active];

  return (
    <section id="who-we-serve" className="scroll-mt-16 overflow-x-clip border-t py-20 md:py-28" style={{ borderColor: C.line, background: TINT }}>
      <Container>
        <SlideIn from="below">
          <Eyebrow>Who we serve</Eyebrow>
          <H2>Built for the people who own the follow-up.</H2>
        </SlideIn>

        <div
          role="tablist"
          aria-label="Who we serve"
          className="mt-9 inline-flex max-w-full flex-wrap gap-1 rounded-[28px] bg-white p-1.5 landing-paper-shadow"
        >
          {AUDIENCES.map((audience, index) => {
            const selected = index === active;
            return (
              <button
                key={audience.id}
                type="button"
                role="tab"
                id={`audience-tab-${audience.id}`}
                aria-selected={selected}
                aria-controls="audience-panel"
                onClick={() => setActive(index)}
                className="flex items-center gap-2.5 rounded-full px-5 py-3 text-[15px] font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#4E7BA6]"
                style={selected ? { background: '#1f2b37', color: '#FFFFFF' } : { color: C.gray }}
              >
                <audience.icon size={17} strokeWidth={1.9} aria-hidden="true" />
                {audience.tab}
              </button>
            );
          })}
        </div>

        <div
          id="audience-panel"
          role="tabpanel"
          aria-labelledby={`audience-tab-${current.id}`}
          className="mt-6 overflow-hidden rounded-[36px] border bg-white landing-paper-shadow"
          style={{ borderColor: C.line }}
        >
          <div className="grid items-stretch lg:grid-cols-2" style={{ background: WASH_SOFT }}>
            <div className="flex min-h-[320px] items-center p-7 sm:p-12 lg:min-h-[520px] lg:p-16">
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={current.id}
                  initial={ready ? { opacity: 0, y: 14 } : false}
                  animate={{ opacity: 1, y: 0 }}
                  exit={ready ? { opacity: 0, y: -10 } : undefined}
                  transition={{ duration: ready ? 0.3 : 0 }}
                >
                  <h3 className="text-[34px] font-normal leading-[1.1] tracking-[-0.01em] md:text-[46px]" style={{ color: C.ink, fontFamily: FONT_SERIF }}>
                    {current.title}
                  </h3>
                  <p className="mt-5 text-[20px] leading-[1.4] md:text-[22px]" style={{ color: C.ink }}>
                    {current.line}
                  </p>
                  <p className="mt-4 max-w-[460px] text-[16px] leading-[1.55]" style={{ color: C.gray }}>
                    {current.body}
                  </p>
                  <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-4">
                    <CtaButton />
                    <button
                      type="button"
                      onClick={() => scrollToId('how-it-works')}
                      className="group inline-flex items-center gap-2 text-[15px] font-semibold"
                      style={{ color: C.ink }}
                    >
                      See how it works
                      <ArrowRight size={16} className="transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
                    </button>
                  </div>
                </motion.div>
              </AnimatePresence>
            </div>
            <div className="relative p-4 sm:p-6 lg:p-8">
              <div className="relative h-full min-h-[320px] overflow-hidden rounded-[28px] lg:min-h-[460px]">
                <AnimatePresence initial={false}>
                  <motion.img
                    key={current.id}
                    src={current.photo.src}
                    alt={current.photo.alt}
                    loading="lazy"
                    initial={ready ? { opacity: 0, scale: 1.04 } : false}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={ready ? { opacity: 0 } : undefined}
                    transition={{ duration: ready ? 0.5 : 0 }}
                    className="absolute inset-0 h-full w-full object-cover"
                    style={{ objectPosition: current.photo.position }}
                  />
                </AnimatePresence>
                <div
                  className="absolute bottom-4 right-4 flex w-[250px] max-w-[calc(100%-2rem)] items-center gap-3 rounded-2xl bg-white p-4 landing-paper-shadow-lg"
                  aria-hidden="true"
                >
                  <span className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full" style={{ background: C.sageBg, color: C.sage }}>
                    <Check size={16} strokeWidth={2.6} />
                  </span>
                  <span className="min-w-0 leading-tight">
                    <span className="block text-[14px] font-semibold" style={{ color: C.ink }}>
                      {current.card.title}
                    </span>
                    <span className="block text-[12.5px]" style={{ color: C.gray }}>
                      {current.card.line}
                    </span>
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </Container>
    </section>
  );
}

/* ─────────────────────── what we learned from patients and providers ─────────────────────── */

/** Counts up fast to the printed value. Renders the final value on the server and with reduced motion. */
function CountUp({ value, prefix = '', suffix = '', decimals = 0 }: { value: number; prefix?: string; suffix?: string; decimals?: number }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const inView = useInView(ref, { once: true, amount: 0.6 });
  const ready = useMotionReady();
  const [shown, setShown] = useState(value);
  const started = useRef(false);

  useEffect(() => {
    if (!ready || started.current) return;
    if (!inView) {
      setShown(0);
      return;
    }
    started.current = true;
    const controls = animate(0, value, {
      duration: 0.9,
      ease: [0.16, 1, 0.3, 1],
      onUpdate: (latest) => setShown(Number(latest.toFixed(decimals))),
      onComplete: () => setShown(value),
    });
    return () => controls.stop();
  }, [ready, inView, value, decimals]);

  return (
    <span ref={ref} className="tabular-nums">
      {prefix}
      {shown.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}
      {suffix}
    </span>
  );
}

const LEARNED: Array<{ value: number; decimals?: number; suffix: string; line: string; color: string }> = [
  { value: 92, suffix: '%', line: 'of patients said they understood their care better.', color: C.coralDeep },
  { value: 95, suffix: '%', line: 'of clinicians said Heather was accurate and saved them time.', color: C.coralDeep },
  { value: 100, suffix: '%', line: 'of cases that needed a clinician were flagged, in clinician-labeled simulation tests.', color: C.skyDeep },
  { value: 1.6, decimals: 1, suffix: '%', line: 'guardrail breaches in the same tests, against 52% for the same AI model without our clinical proprietary harness.', color: C.skyDeep },
];

export function Learned() {
  return (
    <section id="evidence" className="scroll-mt-16 border-t py-20 md:py-28" style={{ borderColor: C.line }}>
      <Container>
        <SlideIn from="below" className="max-w-[860px]">
          <Eyebrow>Evidence</Eyebrow>
          <H2>What we learned from patients and providers.</H2>
        </SlideIn>

        <dl className="mt-12 grid gap-x-8 gap-y-12 border-t pt-12 sm:grid-cols-2 md:mt-16 lg:grid-cols-4" style={{ borderColor: C.line }}>
          {LEARNED.map((item) => (
            <div key={item.line} className="flex flex-col-reverse justify-end">
              <dt className="mt-4 max-w-[260px] text-[18px] leading-[1.4]" style={{ color: C.ink }}>
                {item.line}
              </dt>
              <dd className="text-[72px] font-semibold leading-none tracking-[-0.02em] md:text-[84px]" style={{ color: item.color, fontFamily: FONT_SERIF }}>
                <CountUp value={item.value} decimals={item.decimals} suffix={item.suffix} />
              </dd>
            </div>
          ))}
        </dl>
      </Container>
    </section>
  );
}
