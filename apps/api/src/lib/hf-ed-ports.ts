/**
 * ED improvements ported to heart failure calls (Dec 15, 2026).
 * Plan: docs/tester-workflow/HF_PLAN.md, Part A.
 *
 * Heart failure (HF) calls and ED calls share one call bridge. Several
 * improvements were built for the ED lane only. Porting them to HF changes what
 * real HF patients hear, so each port first applies only to the organizations
 * in HF_ED_PORTS_ORG_SLUGS. The default, demo and clinical-studio, covers the
 * /try tester patients and the Clinical Studio patients. A real HF organization
 * joins the list after the wording is reviewed.
 *
 * Ports so far:
 * - A1: the notes from earlier calls (RECENT CONTACT plus the opening line)
 *   reach the HF phone prompt. Before this, the HF phone prompt
 *   (buildCompactPatientSummary) never printed them.
 * - A2: HF calls read the test patient's simulated clock, as ED calls do.
 * - A3: the first-call opening says "your care team" instead of naming
 *   Jeanette and Kay, the CTP care managers (withHfCareTeamOpening), and so do
 *   the identity lines of the bootstrap prompt. Realtime applies it to the
 *   bootstrap prompt and to every live session prompt. The escalation line
 *   (escalation-destination-label.ts) still names them: Clinical Studio keeps
 *   the CTP wording there on purpose.
 * - A4: the two ED nudges. A cut-off opening is said again once, and a turn
 *   that ends on a statement with nothing asked gets one "continue" nudge after
 *   5 s of silence (realtime.ts, edNudgesApply). HF already had the no-re-greet
 *   line (buildRealtimeAutoInstructions' conversationStarted).
 * - A5: the 9-1-1 line settles instead of looping. Once the patient says they
 *   already called, or declines twice, Heather stops repeating it
 *   (emergency-instruction-limit.ts; the router reads the replies, realtime adds
 *   the settled block). Not the ED "say the place your list names" rule: HF
 *   has no where-to-go list.
 * - A6: the ED listening rules HF lacked (feelings first, probe before
 *   solving, every symptom gets a question; buildHfListeningBlock), the ED plain
 *   words and medicine names lines, and "ask about what they just said first"
 *   in the agenda lead (exploreFirst).
 * - A7 (symptom check) needs no code: it already runs on HF with
 *   FEATURE_SYMPTOM_CHECK on and the org in SYMPTOM_CHECK_ORG_SLUGS.
 *
 * Switch: HF_ED_PORTS. It is on by default; "false" turns every port off.
 * The organization list is resolved once per call. Any doubt means off, which
 * means today's call, byte for byte.
 */
import { createLogger } from '../../../../packages/common/src/logger';
import {
  CARE_COMPANION_OUTBOUND_OPENING_EN,
  CARE_COMPANION_OUTBOUND_OPENING_ES,
  CARE_TEAM_OUTBOUND_OPENING_EN,
  CARE_TEAM_OUTBOUND_OPENING_ES,
} from '../../../../packages/models/src/language-guidelines';
import {
  buildEmergencyInstructionSettledBlock,
  isEdEmergencyLimitsEnabled,
  type EmergencyReply,
} from '../../../../packages/triage/src/emergency-instruction-limit';
import { buildEdConversationCraftBlock } from './ed-discharge-protocol.draft';
import { ED_PLAIN_MEDICINE_NAMES_RULE_EN, ED_PLAIN_WORDS_RULE_EN } from './ed-plain-language';
import { resolveTriageOrgSlug } from './triage-decision/shadow';

const logger = createLogger('hf-ed-ports');

type Env = Record<string, string | undefined>;

export function isHfEdPortsEnabled(env: Env = process.env): boolean {
  return (env.HF_ED_PORTS ?? '').trim().toLowerCase() !== 'false';
}

/** Set but empty = nobody. */
export function hfEdPortsOrgSlugs(env: Env = process.env): Set<string> {
  const raw = env.HF_ED_PORTS_ORG_SLUGS ?? 'demo,clinical-studio';
  return new Set(raw.split(',').map((slug) => slug.trim().toLowerCase()).filter(Boolean));
}

/** Does this HF call get the ED ports? Never throws; an unreadable organization = no. */
export async function isHfEdPortsForCall(
  input: { patientId: string | null | undefined; organizationId?: string | null },
  deps: { env?: Env; orgSlug?: typeof resolveTriageOrgSlug } = {}
): Promise<boolean> {
  const env = deps.env ?? process.env;
  if (!isHfEdPortsEnabled(env) || !input.patientId) return false;
  const slugs = hfEdPortsOrgSlugs(env);
  if (slugs.size === 0) return false;
  try {
    const slug = await (deps.orgSlug ?? resolveTriageOrgSlug)({
      patientId: input.patientId,
      organizationId: input.organizationId,
    });
    return Boolean(slug && slugs.has(slug.toLowerCase()));
  } catch (error) {
    logger.warn('HF ED ports: organization lookup failed; treating as off', {
      patientId: input.patientId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * A3: each exact line that names the CTP care managers in an HF call's
 * introduction, and its replacement. The first-call opening (language-
 * guidelines.ts) and the identity lines of the HF prompt (hf-system-prompt.ts:
 * HF_IDENTITY_*, HF_TRUST_IDENTITY_*). A test pins every `from` to its source,
 * so a reworded source fails the build instead of silently keeping the names.
 */
export const HF_CARE_TEAM_SWAPS: ReadonlyArray<{ from: string; to: string }> = [
  { from: CARE_COMPANION_OUTBOUND_OPENING_EN, to: CARE_TEAM_OUTBOUND_OPENING_EN },
  { from: CARE_COMPANION_OUTBOUND_OPENING_ES, to: CARE_TEAM_OUTBOUND_OPENING_ES },
  {
    from: "You are part of the patient's care team, and your outreach is overseen/operated by Jeanette and Kay, the Care Managers.",
    to: "You are part of the patient's care team.",
  },
  {
    from: 'Eres parte del equipo de atención del paciente, y tu comunicación está supervisada/operada por Jeanette y Kay, las Administradoras de Cuidado.',
    to: 'Eres parte del equipo de atención del paciente.',
  },
  {
    from: "- Clearly identify yourself and why you're contacting them (include Jeanette & Kay for trust):",
    to: "- Clearly identify yourself and why you're contacting them:",
  },
  {
    from: 'calling on behalf of your care team. Jeanette and Kay — your Care Managers — asked me to check in',
    to: 'calling on behalf of your care team. They asked me to check in',
  },
  {
    from: '- Identifícate claramente y explica por qué los contactas (incluye a Jeanette y Kay para confianza):',
    to: '- Identifícate claramente y explica por qué los contactas:',
  },
  {
    from: 'llamando en nombre de su equipo de atención. Jeanette y Kay — sus Administradoras de Cuidado — me pidieron que haga un chequeo',
    to: 'llamando en nombre de su equipo de atención. Me pidieron que haga un chequeo',
  },
];

/**
 * A3: the HF introduction without the CTP care managers' names. Replaces each
 * exact line of HF_CARE_TEAM_SWAPS wherever a prompt carries it; any other text
 * is left as it is, so a prompt without them is unchanged.
 */
export function withHfCareTeamOpening(prompt: string): string {
  return HF_CARE_TEAM_SWAPS.reduce((text, swap) => text.split(swap.from).join(swap.to), prompt);
}

/**
 * A6: the ED listening rules the HF prompt lacks, taken from the ED block
 * itself (rules 1 to 3, word for word, so the two never drift). The HF prompt
 * already has the others in its own words: only what they said on this call,
 * audible distress, everything is recorded. Rule 7 is left out because it
 * names the ED knowledge bank. English only: the HF live prompt is English.
 */
const HF_LISTENING_RULES = ['1. ', '2. ', '3. '] as const;

export function buildHfListeningBlock(): string {
  const [header, ...lines] = buildEdConversationCraftBlock('en').split('\n');
  const rules = lines.filter((line) => HF_LISTENING_RULES.some((number) => line.startsWith(number)));
  return [
    header,
    ...rules,
    '',
    '=== PLAIN WORDS ===',
    ED_PLAIN_WORDS_RULE_EN,
    ED_PLAIN_MEDICINE_NAMES_RULE_EN,
  ].join('\n');
}

/**
 * The runtime blocks an HF call with the ports gets on every session update.
 * The listening block always (it is PHI-free); the settled 9-1-1 block (A5)
 * once the patient has answered the line, after identity only, and not with
 * ED_EMERGENCY_LIMITS=false.
 */
export function hfEdPortBlocks(input: { identityVerified: boolean; settled: EmergencyReply | null }): string[] {
  const blocks = [buildHfListeningBlock()];
  if (input.identityVerified && input.settled && isEdEmergencyLimitsEnabled()) {
    blocks.push(buildEmergencyInstructionSettledBlock(input.settled));
  }
  return blocks;
}
