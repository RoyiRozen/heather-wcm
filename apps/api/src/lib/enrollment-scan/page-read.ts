/**
 * Enrollment scan: one vision read of one page (PLAN section 3.6). Owner: Agent B.
 *
 * The same prompt, user text and tolerant reply parse as the discharge-photos
 * reader, but under the feature `enrollment_scan_read` and through
 * `ports.chat`. A model error or a timeout throws (the caller decides); a reply
 * that does not parse is an unreadable page. Never logs anything: the image and
 * the reply hold PHI.
 *
 * PAPER_FACTS (paper-facts PLAN section 3.3, on by default): the system prompt
 * gains ENROLLMENT_SCAN_READ_ADDENDUM after one space, so the page text keeps
 * the lines the paper-facts pass reads. Switch off: the request is
 * byte-identical to before. The patient photo lane (discharge-photos/page-reader.ts)
 * never gets the addendum.
 */
import type { EnrollmentScanPorts, PageRead } from '../../../../../packages/triage/src/enrollment-scan/types';
import { SCAN_LIMITS } from '../../../../../packages/triage/src/enrollment-scan/types';
import { isPaperFactsEnabled } from '../../../../../packages/triage/src/paper-facts/settings';
import {
  DISCHARGE_PHOTO_READ_SYSTEM_PROMPT,
  DISCHARGE_PHOTO_READ_USER_TEXT,
  parsePageReadReply,
} from '../discharge-photos/page-reader';

/** PAPER_FACTS: what the page reader also keeps for the paper-facts pass. Exact text: paper-facts PLAN section 3.3. */
export const ENROLLMENT_SCAN_READ_ADDENDUM =
  'In text, also keep these lines exactly as printed, each on its own line: every medication group heading (for example "START taking these medications" or "STOP taking:"), each medicine\'s name with its strength at the start of its own line, "Commonly known as", "Signed by", "Last time this was given", "For:", "What changed", any note under a medicine, the "Where to pick up your medications" block, the "Where To Get Help" block with every label and phone number, and every follow-up or referral with its phone number. ' +
  'When a medicine row has a Morning, Around Noon, Evening, Bedtime or As Needed grid, add one line under that medicine: "Schedule: " followed by the column names that are marked for it, separated by commas. ' +
  'This "Schedule:" line is the only place you may write words that are not printed. Write nothing for a grid you cannot read.';

/** The page reader's system prompt: the shared one, plus the addendum when PAPER_FACTS is on. */
export function enrollmentScanReadSystemPrompt(env: NodeJS.ProcessEnv = process.env): string {
  return isPaperFactsEnabled(env)
    ? `${DISCHARGE_PHOTO_READ_SYSTEM_PROMPT} ${ENROLLMENT_SCAN_READ_ADDENDUM}`
    : DISCHARGE_PHOTO_READ_SYSTEM_PROMPT;
}

/** A second bound in case a chat port does not enforce its own timeout. */
function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(Object.assign(new Error('model_timeout'), { code: 'model_timeout', retryable: true })),
      timeoutMs
    );
    (timer as { unref?: () => void }).unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function readEnrollmentScanPage(
  image: { buffer: Buffer; contentType: string },
  ports: Pick<EnrollmentScanPorts, 'chat'>,
  opts?: { model?: string }
): Promise<PageRead> {
  const dataUrl = `data:${image.contentType};base64,${image.buffer.toString('base64')}`;
  const reply = await withTimeout(
    ports.chat({
      feature: 'enrollment_scan_read',
      ...(opts?.model ? { model: opts.model } : {}),
      messages: [
        { role: 'system', content: enrollmentScanReadSystemPrompt() },
        {
          role: 'user',
          content: [
            { type: 'text', text: DISCHARGE_PHOTO_READ_USER_TEXT },
            { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } },
          ],
        },
      ],
      maxTokens: 4000,
      temperature: 0,
      jsonObject: true,
      timeoutMs: SCAN_LIMITS.pageReadTimeoutMs,
    }),
    SCAN_LIMITS.pageReadTimeoutMs
  );
  return parsePageReadReply(reply.text, reply.model || opts?.model);
}
