import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { motion } from 'framer-motion';
import { Check } from 'lucide-react';
import { C, LOGO_SRC, navigateToLanding, navigateToLogin, scrollToId } from './theme';
import { CTA_LABEL, FAQ_ITEMS } from './content';
import { Container, Eyebrow, H2, IconArrow, Lead, Reveal } from './ui';
import { useOpeningPanel } from './scroll';

export function Faq() {
  return (
    <section id="faq" className="scroll-mt-16 border-t py-20 md:py-28" style={{ borderColor: C.line }}>
      <Container>
        <div className="grid gap-10 md:grid-cols-[.8fr_1.2fr] md:gap-16">
          <Reveal>
            <H2>Questions.</H2>
          </Reveal>
          <Reveal delay={120}>
            <div className="border-t" style={{ borderColor: C.line }}>
              {FAQ_ITEMS.map((item) => (
                <details key={item.q} className="group border-b" style={{ borderColor: C.line }}>
                  <summary
                    className="flex cursor-pointer list-none items-center justify-between gap-4 py-5 text-[17px] font-semibold leading-[1.35] md:text-[18px] [&::-webkit-details-marker]:hidden"
                    style={{ color: C.ink }}
                  >
                    {item.q}
                    <span
                      className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-full text-[16px] transition-transform group-open:rotate-45"
                      style={{ background: C.skyBg, color: C.skyDeep }}
                      aria-hidden="true"
                    >
                      +
                    </span>
                  </summary>
                  <p className="pb-6 pr-10 text-[15px] leading-[1.65]" style={{ color: C.gray }}>
                    {item.a}
                  </p>
                </details>
              ))}
            </div>
          </Reveal>
        </div>
      </Container>
    </section>
  );
}

type DemoForm = {
  name: string;
  email: string;
  organization: string;
  role: string;
  annualDischarges: string;
  challenge: string;
};

const FIELDS: Array<{
  label: string;
  key: keyof DemoForm;
  type: string;
  required: boolean;
  placeholder: string;
  span?: boolean;
}> = [
  { label: 'Name', key: 'name', type: 'text', required: true, placeholder: 'Jane Smith' },
  { label: 'Work email', key: 'email', type: 'email', required: true, placeholder: 'jane@hospital.org' },
  {
    label: 'Hospital / health system',
    key: 'organization',
    type: 'text',
    required: true,
    placeholder: 'Valley Regional Health',
    span: true,
  },
  { label: 'Role', key: 'role', type: 'text', required: true, placeholder: 'Chief Medical Officer' },
  {
    label: 'Annual ED discharges',
    key: 'annualDischarges',
    type: 'text',
    required: false,
    placeholder: '~40,000 (optional)',
  },
  {
    label: 'What are you trying to move?',
    key: 'challenge',
    type: 'text',
    required: false,
    placeholder: 'e.g. missed follow-up visits (optional)',
    span: true,
  },
];

/** The final call to action. The form posts to /api/demo-request exactly as before. */
export function Contact() {
  const [form, setForm] = useState<DemoForm>({
    name: '',
    email: '',
    organization: '',
    role: '',
    annualDischarges: '',
    challenge: '',
  });
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const sectionRef = useRef<HTMLElement | null>(null);
  const opening = useOpeningPanel(sectionRef);

  const setField = (key: keyof DemoForm) => (event: ChangeEvent<HTMLInputElement>) => {
    setForm((current) => ({ ...current, [key]: event.target.value }));
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);

    try {
      const response = await fetch('/api/demo-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });

      if (response.ok) {
        setDone(true);
        return;
      }

      let message = 'Something went wrong on our end. Please try again, or email us directly.';
      try {
        const data = (await response.json()) as { error?: string; message?: string };
        message = data.message || data.error || message;
      } catch {
        // Ignore malformed error bodies and keep the generic message.
      }

      window.alert(message);
    } catch {
      window.alert('Something went wrong on our end. Please try again, or email us directly.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <motion.section
      ref={sectionRef}
      id="demo"
      data-nav-theme="dark"
      className="relative scroll-mt-16 overflow-hidden py-20 md:py-28"
      style={{ background: C.ink, ...opening.panel }}
    >
      <div
        className="pointer-events-none absolute inset-0"
        aria-hidden="true"
        style={{ background: `radial-gradient(circle at 92% 8%, ${C.sky}2B 0%, transparent 44%), radial-gradient(circle at 4% 96%, ${C.coral}26 0%, transparent 40%)` }}
      />
      <Container className="relative">
        <div className="grid items-start gap-12 lg:grid-cols-[1fr_.95fr] lg:gap-16">
          <div>
            <img src={LOGO_SRC} alt="" width={134} height={28} className="mb-10 h-7 w-auto" />
            <Eyebrow onDark>Partner program</Eyebrow>
            <H2 onDark className="mb-6">
              Join our partner program.
            </H2>
            <Lead onDark className="max-w-[480px]">
              We start with one group of your ER patients and agree on the measure before launch.
            </Lead>
            <p
              className="mt-6 inline-block rounded-full px-4 py-2 text-[14px] font-semibold"
              style={{ background: 'rgba(242,127,104,.16)', color: '#F9B5A6' }}
            >
              Limited spots.
            </p>
            <p className="mt-12 hidden text-[22px] font-medium leading-[1.3] tracking-[-0.01em] text-white/80 lg:block">
              Follow-up care, at digital scale.
            </p>
          </div>

          <div>
            {done ? (
              <div className="rounded-[28px] bg-white p-8 text-center" role="status">
                <p className="mb-2 text-[18px] font-semibold" style={{ color: C.ink }}>
                  Thanks, we&apos;ve got your request.
                </p>
                <p className="text-[14px]" style={{ color: C.gray }}>
                  Our team will reach out shortly to schedule your demo.
                </p>
              </div>
            ) : (
              <form onSubmit={submit} className="rounded-[28px] bg-white p-6 md:p-8">
                <p className="mb-1 text-[18px] font-semibold tracking-[-0.01em]" style={{ color: C.ink }}>
                  {CTA_LABEL}
                </p>
                <p className="mb-5 text-[13px]" style={{ color: C.gray }}>
                  We&apos;ll come back with times and a short agenda.
                </p>
                <div className="grid gap-3.5 md:grid-cols-2">
                  {FIELDS.map((field) => (
                    <div key={field.key} className={field.span ? 'md:col-span-2' : ''}>
                      <label htmlFor={`demo-${field.key}`} className="mb-1.5 block text-[12px] font-medium" style={{ color: C.ink }}>
                        {field.label}
                      </label>
                      <input
                        id={`demo-${field.key}`}
                        type={field.type}
                        required={field.required}
                        value={form[field.key]}
                        onChange={setField(field.key)}
                        placeholder={field.placeholder}
                        className="w-full rounded-xl border border-gray-200 px-3.5 py-3 text-[16px] transition focus:border-[#F27F68] focus:outline-none md:text-[14px]"
                        style={{ background: C.field }}
                      />
                    </div>
                  ))}
                </div>
                <button
                  type="submit"
                  disabled={busy}
                  className="group mt-6 flex w-full items-center justify-center gap-2 rounded-full py-3.5 text-[15px] font-semibold transition hover:opacity-90 disabled:opacity-50"
                  style={{ background: C.coral, color: C.ink }}
                >
                  {busy ? 'Submitting...' : CTA_LABEL}
                  {!busy && <IconArrow className="transition-transform group-hover:translate-x-0.5" />}
                </button>
                <div className="mt-4 flex flex-wrap justify-center gap-x-5 gap-y-2 border-t pt-4" style={{ borderColor: C.line }}>
                  {['No EHR integration to start', 'Measure agreed before launch'].map((text) => (
                    <span key={text} className="flex items-center gap-1.5 text-[12px]" style={{ color: C.gray }}>
                      <Check size={13} strokeWidth={2.6} color={C.sage} aria-hidden="true" /> {text}
                    </span>
                  ))}
                </div>
              </form>
            )}
            <p className="mt-10 text-center text-[20px] font-medium leading-[1.3] text-white/80 lg:hidden">
              Follow-up care, at digital scale.
            </p>
          </div>
        </div>
      </Container>
    </motion.section>
  );
}

const FOOTER_LINKS: Array<{ label: string; id: string }> = [
  { label: 'How it works', id: 'how-it-works' },
  { label: 'Outcomes', id: 'outcomes' },
  { label: 'Who we serve', id: 'who-we-serve' },
  { label: 'Evidence', id: 'evidence' },
];

export function Footer() {
  return (
    <footer data-nav-theme="dark" className="border-t border-white/10 pb-28 pt-12 md:pb-12" style={{ background: C.ink }}>
      <Container>
        <div className="flex flex-col gap-8 md:flex-row md:items-start md:justify-between">
          <div className="max-w-[420px]">
            <a href="/landing" onClick={navigateToLanding} aria-label="MedComm home">
              <img src={LOGO_SRC} alt="MedComm" width={124} height={26} className="h-[26px] w-auto" />
            </a>
            <p className="mt-5 text-[17px] font-medium leading-[1.4] text-white/85">
              Patient care breaks between visits. We make sure it doesn&rsquo;t.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-[13px] text-white/60">
            {FOOTER_LINKS.map((link) => (
              <a key={link.id} href={`#${link.id}`} className="transition hover:text-white">
                {link.label}
              </a>
            ))}
            <a href="#demo" className="transition hover:text-white">
              {CTA_LABEL}
            </a>
            <a href="/login" onClick={navigateToLogin} className="transition hover:text-white">
              Log in
            </a>
          </div>
        </div>
        <p className="mt-10 text-[12px] leading-[1.7] text-white/55">
          Heather supports your care plan. She does not diagnose or prescribe. In an emergency, call 911.
        </p>
        <div className="mt-5 flex flex-col items-start justify-between gap-3 border-t border-white/10 pt-5 text-[12px] text-white/50 md:flex-row md:items-center">
          <span>&copy; 2026 MedComm Health Inc.</span>
          <div className="flex gap-5">
            <a href="/opt-in/privacy.html" className="transition hover:text-white/80">
              Privacy
            </a>
            <a href="/opt-in/terms.html" className="transition hover:text-white/80">
              Terms
            </a>
            <a href="/opt-in/consent.html" className="transition hover:text-white/80">
              HIPAA
            </a>
            <span>Responsible AI</span>
          </div>
        </div>
      </Container>
    </footer>
  );
}

/** Sticky mobile call to action. Appears once the hero button has scrolled away. */
export function MobileCta() {
  const [show, setShow] = useState(false);

  useEffect(() => {
    const onScroll = () => {
      const form = document.getElementById('demo');
      const formTop = form ? form.getBoundingClientRect().top : Number.POSITIVE_INFINITY;
      // Hide again once the form itself is on screen.
      setShow(window.scrollY > 640 && formTop > window.innerHeight * 0.6);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  if (!show) return null;

  return (
    <div className="fixed inset-x-4 bottom-4 z-40 md:hidden">
      <button
        type="button"
        onClick={() => scrollToId('demo')}
        className="w-full rounded-full py-3.5 text-[15px] font-semibold shadow-xl"
        style={{ background: C.coral, color: C.ink }}
      >
        {CTA_LABEL}
      </button>
    </div>
  );
}
