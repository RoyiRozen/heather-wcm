/**
 * Which orders need prior authorization (close the loop, C4.3). Pure.
 *
 * The rules are DEMO DATA in config/prior-auth-rules.json (see its comment):
 * real rules come from a payer's Coverage Requirements Discovery (Da Vinci CRD).
 * Drug orders never match — CMS-0057-F excludes drugs, so a drug PA stays a
 * prescriber handoff found by the pharmacy call.
 */
import rulesJson from '../../../config/prior-auth-rules.json';

export interface PriorAuthRule {
  id: string;
  payerMatch: { payerClass?: string; clearinghousePayerId?: string; isMedicareAdvantage?: boolean };
  codeSystem: 'cpt' | 'hcpcs';
  code: string;
  expedited: boolean;
  note?: string;
}

export interface PriorAuthRules {
  demoData: boolean;
  rules: PriorAuthRule[];
}

export interface PriorAuthOrderInput {
  kind: string;
  codeSystem: string | null;
  cptOrHcpcs: string | null;
}

export interface PriorAuthCoverageInput {
  payerClass: string;
  isMedicareAdvantage: boolean | null;
  clearinghousePayerId?: string | null;
}

export function loadPriorAuthRules(): PriorAuthRules {
  return rulesJson as PriorAuthRules;
}

/** The matching rule, or null. Never matches a drug order or a missing coverage. */
export function needsPriorAuth(
  order: PriorAuthOrderInput,
  coverage: PriorAuthCoverageInput | null,
  rules: PriorAuthRules = loadPriorAuthRules()
): PriorAuthRule | null {
  if (!coverage || !order.cptOrHcpcs) return null;
  if (order.kind === 'medication' || order.kind === 'drug') return null;
  const system = order.codeSystem === 'hcpcs' ? 'hcpcs' : order.codeSystem === 'cpt' ? 'cpt' : null;
  if (!system) return null;
  return (
    rules.rules.find((rule) => {
      if (rule.codeSystem !== system || rule.code !== order.cptOrHcpcs) return false;
      const m = rule.payerMatch;
      if (m.payerClass && m.payerClass !== coverage.payerClass) return false;
      if (m.isMedicareAdvantage !== undefined && m.isMedicareAdvantage !== (coverage.isMedicareAdvantage === true)) return false;
      if (m.clearinghousePayerId && m.clearinghousePayerId !== coverage.clearinghousePayerId) return false;
      return true;
    }) ?? null
  );
}
