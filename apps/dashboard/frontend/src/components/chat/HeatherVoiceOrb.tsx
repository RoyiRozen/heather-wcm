import { motion, useReducedMotion } from 'framer-motion';

type OrbStatus = 'idle' | 'ready' | 'listening' | 'speaking' | 'disabled';

export default function HeatherVoiceOrb({
  logoSrc,
  status,
}: {
  logoSrc: string;
  status: OrbStatus;
}) {
  const prefersReducedMotion = useReducedMotion();

  const glowColor =
    status === 'disabled'
      ? 'rgba(148, 163, 184, 0.24)'
      : status === 'listening'
        ? 'rgba(253, 182, 170, 0.42)'
        : status === 'speaking'
          ? 'rgba(175, 207, 241, 0.46)'
          : 'rgba(175, 207, 241, 0.28)';

  const ringAnimation = prefersReducedMotion
    ? { opacity: 0.22, scale: 1 }
    : {
        opacity: [0.1, 0.28, 0.08],
        scale: status === 'speaking' ? [1, 1.12, 1.02] : [1, 1.08, 1],
      };

  const coreAnimation = prefersReducedMotion
    ? { scale: 1 }
    : {
        scale:
          status === 'speaking'
            ? [1, 1.04, 1.08, 1.03]
            : status === 'listening'
              ? [1, 1.03, 1.01]
              : [1, 1.01, 1],
      };

  return (
    <div className="relative flex items-center justify-center">
      <motion.div
        aria-hidden="true"
        className="absolute h-[16rem] w-[16rem] rounded-full border border-white/55"
        style={{ boxShadow: `0 0 60px ${glowColor}` }}
        animate={ringAnimation}
        transition={{ duration: 2.4, repeat: Infinity, ease: 'easeInOut' }}
      />
      <motion.div
        aria-hidden="true"
        className="absolute h-[22rem] w-[22rem] rounded-full border border-white/30"
        style={{ boxShadow: `0 0 120px ${glowColor}` }}
        animate={prefersReducedMotion ? { opacity: 0.14, scale: 1 } : { opacity: [0.08, 0.18, 0.06], scale: [1, 1.14, 1] }}
        transition={{ duration: 3.6, repeat: Infinity, ease: 'easeInOut', delay: 0.25 }}
      />
      <motion.div
        className="relative flex h-56 w-56 items-center justify-center rounded-full border border-white/70 bg-white/80 p-6 shadow-[0_24px_80px_rgba(70,70,70,0.12)] backdrop-blur-xl sm:h-64 sm:w-64"
        animate={coreAnimation}
        transition={{ duration: 1.8, repeat: Infinity, ease: 'easeInOut' }}
      >
        <div
          className="absolute inset-3 rounded-full"
          style={{
            background:
              status === 'disabled'
                ? 'radial-gradient(circle at 30% 30%, rgba(255,255,255,0.92) 0%, rgba(226,232,240,0.9) 100%)'
                : 'radial-gradient(circle at 30% 30%, rgba(255,255,255,0.96) 0%, rgba(253,182,170,0.22) 42%, rgba(175,207,241,0.26) 100%)',
          }}
        />
        <motion.div
          className="relative z-10 flex h-44 w-44 items-center justify-center rounded-full border border-white/80 bg-white/92 p-8 shadow-inner sm:h-52 sm:w-52"
          animate={
            prefersReducedMotion || status === 'disabled'
              ? { rotate: 0 }
              : { rotate: status === 'speaking' ? [0, -2, 2, 0] : [0, 1, 0] }
          }
          transition={{ duration: 4, repeat: Infinity, ease: 'easeInOut' }}
        >
          <img
            src={logoSrc}
            alt="Heather"
            className="h-full w-full object-contain"
          />
        </motion.div>
      </motion.div>
    </div>
  );
}
