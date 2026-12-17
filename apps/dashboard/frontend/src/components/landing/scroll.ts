import { useEffect, useState, type RefObject } from 'react';
import { useMotionTemplate, useReducedMotion, useScroll, useTransform, type MotionStyle } from 'framer-motion';

/** True once mounted in the browser and motion is allowed. Scroll effects are added only then. */
export function useMotionReady(): boolean {
  const reduce = useReducedMotion();
  const [live, setLive] = useState(false);
  useEffect(() => setLive(true), []);
  return live && !reduce;
}

/**
 * A panel that opens from an inset rounded card to full width as it scrolls in.
 * Returns the style for the panel and for its content.
 */
export function useOpeningPanel(ref: RefObject<HTMLElement | null>): { panel: MotionStyle; content: MotionStyle } {
  const ready = useMotionReady();
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start end', 'start 0.18'] });
  const inset = useTransform(scrollYProgress, [0, 1], [9, 0]);
  const radius = useTransform(scrollYProgress, [0, 1], [48, 0]);
  const clipPath = useMotionTemplate`inset(0% ${inset}% 0% ${inset}% round ${radius}px ${radius}px 0px 0px)`;
  const y = useTransform(scrollYProgress, [0, 1], [56, 0]);
  const opacity = useTransform(scrollYProgress, [0.15, 0.85], [0.35, 1]);
  return ready ? { panel: { clipPath }, content: { y, opacity } } : { panel: {}, content: {} };
}
