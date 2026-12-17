import { useRef } from 'react';
import { motion } from 'framer-motion';
import { ArrowRight } from 'lucide-react';
import { C, FONT_MONO, FONT_SERIF, TINT, WASH_SOFT } from './theme';
import { Container, Eyebrow, H2, Lead, Reveal, ScrollGrow, SlideIn } from './ui';
import { useOpeningPanel } from './scroll';
import PatientWeek from './PatientWeek';
import DashboardMock from './DashboardMock';

function BigNumber({ prefix, value, color }: { prefix?: string; value: string; color: string }) {
  return (
    <p className="whitespace-nowrap leading-[0.95]" style={{ color, fontFamily: FONT_SERIF }}>
      {prefix && (
        <span className="mb-1 block text-[20px] font-normal md:text-[24px]" style={{ color: C.gray, fontFamily: FONT_MONO }}>
          {prefix}
        </span>
      )}
      <span className="block text-[68px] font-semibold tracking-[-0.03em] sm:text-[84px] lg:text-[100px]">{value}</span>
    </p>
  );
}

/** A second-tier number: smaller than BigNumber, with one line under it. */
function MidStat({ value, caption, color }: { value: string; caption: string; color: string }) {
  return (
    <div>
      <p className="whitespace-nowrap text-[40px] font-semibold leading-none tracking-[-0.02em] sm:text-[46px]" style={{ color, fontFamily: FONT_SERIF }}>
        {value}
      </p>
      <p className="mt-2.5 text-[16px] leading-[1.4]" style={{ color: C.ink }}>
        {caption}
      </p>
    </div>
  );
}

/**
 * The first thing after the hero: a dark panel that opens to full width as it
 * scrolls into view (the page's one big color change). It holds the patient
 * problem. Without JavaScript, and with reduced motion, it is simply shown.
 */
export function PatientProblem() {
  const ref = useRef<HTMLElement | null>(null);
  const opening = useOpeningPanel(ref);

  return (
    <motion.section
      ref={ref}
      id="problem"
      data-nav-theme="dark"
      className="relative flex min-h-[78vh] scroll-mt-16 items-center overflow-hidden py-24 md:py-32"
      style={{ background: C.ink, ...opening.panel }}
    >
      {/* the brand colors as light inside the dark panel: Coral, Lavender, Sky */}
      <div
        className="pointer-events-none absolute inset-0"
        aria-hidden="true"
        style={{
          background: `radial-gradient(60% 70% at 0% 100%, ${C.coral}66 0%, transparent 62%), radial-gradient(50% 60% at 52% 118%, ${C.lavender}55 0%, transparent 60%), radial-gradient(62% 72% at 100% 0%, ${C.sky}5C 0%, transparent 60%)`,
        }}
      />
      <Container className="relative">
        <motion.div className="grid w-full items-center gap-14 lg:grid-cols-[1fr_1fr] lg:gap-20" style={opening.content}>
          <div>
            <Eyebrow onDark>The patient</Eyebrow>
            <H2 onDark className="mb-6">
              Patients leave the ER overwhelmed.
            </H2>
            <Lead onDark className="max-w-[480px]">
              They don&rsquo;t know what to do next, who to see, or how to get there.
            </Lead>
            <p className="mt-6 text-[34px] font-bold leading-[1.1] tracking-[-0.01em] text-white md:text-[44px]" style={{ fontFamily: FONT_SERIF }}>
              So they go back.
            </p>
          </div>
          <dl className="grid gap-x-10 gap-y-10 border-t pt-10 sm:grid-cols-2 lg:border-l lg:border-t-0 lg:pl-14 lg:pt-0" style={{ borderColor: 'rgba(255,255,255,.16)' }}>
            {[
              { value: '1 in 5', line: 'patients are back in the ER within 30 days.' },
              { value: '~110M', line: 'ER patients go home each year, with no one reaching out.' },
            ].map((stat) => (
              <div key={stat.value} className="flex flex-col-reverse justify-end">
                <dt className="mt-4 text-[19px] leading-[1.4] text-white md:text-[21px]">{stat.line}</dt>
                <dd className="whitespace-nowrap text-[68px] font-semibold leading-none tracking-[-0.02em] md:text-[84px]" style={{ color: C.coral, fontFamily: FONT_SERIF }}>
                  {stat.value}
                </dd>
              </div>
            ))}
          </dl>
        </motion.div>
      </Container>
    </motion.section>
  );
}

export function SystemProblem() {
  return (
    <section className="overflow-x-clip py-9 md:py-12">
      <Container>
        <div className="grid items-center gap-8 lg:grid-cols-[.85fr_1.15fr] lg:gap-14">
          <SlideIn from="left" className="order-2 lg:order-1">
            <BigNumber prefix="About" value="6 in 10" color={C.skyDeep} />
            <p className="mt-3 max-w-[440px] text-[20px] leading-[1.35] md:text-[22px]" style={{ color: C.ink }}>
              ER referrals never become a visit in the hospital&rsquo;s own clinics.
            </p>
          </SlideIn>
          <SlideIn from="right" delay={0.1} className="order-1 lg:order-2 lg:border-l lg:pl-12" style={{ borderColor: C.line }}>
            <Eyebrow>The health system</Eyebrow>
            <H2 className="mb-4">After discharge, no one is reaching out.</H2>
            <Lead className="max-w-[540px]">
              The referral is on paper. Nobody calls. The visit never gets booked, or it gets booked somewhere else.
            </Lead>
            <div className="mt-6 grid max-w-[640px] gap-x-6 gap-y-6 border-t pt-6 sm:grid-cols-3" style={{ borderColor: C.line }}>
              <MidStat value="~$20M" caption="in lost revenue for the average U.S. health system." color={C.skyDeep} />
              <MidStat value="~$800" caption="per patient to run a manual care management program, in nurse time alone." color={C.skyDeep} />
              <MidStat value="~50%" caption="of patients are reached by a nurse's follow-up call, even after 2 to 3 tries." color={C.skyDeep} />
            </div>
          </SlideIn>
        </div>
      </Container>
    </section>
  );
}

const ACTIONS: Array<{ n: string; title: string; line: string; img: string; alt: string }> = [
  {
    n: '01',
    title: 'Reinforces the plan.',
    line: 'She goes over the instructions in plain words and checks the patient can say them back.',
    img: '/landing-page/action-plan.webp',
    alt: 'A man at his kitchen table with discharge papers, talking on the phone',
  },
  {
    n: '02',
    title: 'Books the follow-up.',
    line: 'She calls the clinic, finds a time that works, and keeps the visit in your network.',
    img: '/landing-page/action-book.webp',
    alt: 'A clinic scheduler on the phone with a calendar open',
  },
  {
    n: '03',
    title: 'Flags concerns early.',
    line: 'She asks the right questions and brings your team in before a return.',
    img: '/landing-page/action-flag.webp',
    alt: 'A nurse on the phone with a concerned look, calling a patient',
  },
];

const STRIP = ['Care plan', 'Heather executes', 'Completed care'];

export function Solution() {
  return (
    <section id="how-it-works" className="scroll-mt-16 border-t py-16 md:py-24" style={{ borderColor: C.line, background: TINT }}>
      <Container>
        <Reveal className="max-w-[820px]">
          <Eyebrow>The solution</Eyebrow>
          <H2>Heather follows every patient after the ER.</H2>
        </Reveal>

        <div className="mt-10 grid gap-5 md:mt-12 md:grid-cols-3">
          {ACTIONS.map((action, index) => (
            <SlideIn
              key={action.n}
              from="below"
              delay={index * 0.12}
              className="overflow-hidden rounded-[28px] border bg-white landing-paper-shadow"
              style={{ borderColor: C.line }}
            >
              <img src={action.img} alt={action.alt} loading="lazy" width={800} height={600} className="aspect-[4/3] w-full object-cover" />
              <div className="p-6 md:p-7">
                <p className="mb-3 text-[13px] font-semibold tabular-nums" style={{ color: C.coralDeep }}>
                  {action.n}
                </p>
                <h3 className="mb-2 text-[24px] font-semibold leading-[1.25]" style={{ color: C.ink, fontFamily: FONT_SERIF }}>
                  {action.title}
                </h3>
                <p className="text-[15px] leading-[1.55]" style={{ color: C.gray }}>
                  {action.line}
                </p>
              </div>
            </SlideIn>
          ))}
        </div>

        <Reveal className="mt-10 flex flex-col items-start gap-6 md:mt-12 lg:flex-row lg:items-center lg:justify-between">
          <ol className="flex flex-col items-start gap-2 sm:flex-row sm:items-center" aria-label="Care plan, then Heather executes, then completed care">
            {STRIP.map((label, index) => (
              <li key={label} className="flex flex-col items-start gap-2 sm:flex-row sm:items-center">
                <span
                  className="whitespace-nowrap rounded-full px-4 py-2 text-[14px] font-semibold"
                  style={
                    index === 1
                      ? { background: C.coral, color: C.ink }
                      : { background: '#FFFFFF', color: C.ink, boxShadow: `inset 0 0 0 1px ${C.line}` }
                  }
                >
                  {label}
                </span>
                {index < STRIP.length - 1 && <ArrowRight size={16} color={C.grayFaint} aria-hidden="true" className="ml-4 rotate-90 sm:ml-0 sm:rotate-0" />}
              </li>
            ))}
          </ol>
          <p className="max-w-[420px] text-[15px] leading-[1.55] lg:text-right" style={{ color: C.gray }}>
            She works from the discharge plan your clinicians wrote.{' '}
            <strong className="font-semibold" style={{ color: C.ink }}>
              No EHR integration to start.
            </strong>
          </p>
        </Reveal>

        {/* wider than the text column, so the animation is shorter and fits one screen */}
        <div className="relative left-1/2 mt-10 w-[min(1400px,95vw)] -translate-x-1/2 md:mt-12">
          <PatientWeek />
        </div>
      </Container>
    </section>
  );
}

export function SeeIt() {
  return (
    <section className="border-t py-16 md:py-24" style={{ borderColor: C.line, background: WASH_SOFT }}>
      <Container>
        <Reveal className="mx-auto mb-10 max-w-[760px] text-center md:mb-14">
          <div className="flex justify-center">
            <Eyebrow>The product</Eyebrow>
          </div>
          <H2>Your team sees who needs them first.</H2>
        </Reveal>
        <ScrollGrow className="mx-auto max-w-[1020px]">
          <DashboardMock />
        </ScrollGrow>
        <Reveal className="mx-auto mt-10 max-w-[620px] text-center md:mt-12">
          <Lead>One list. Patients who need a person are at the top, with the context already written.</Lead>
        </Reveal>
      </Container>
    </section>
  );
}
