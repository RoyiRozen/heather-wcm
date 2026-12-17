/**
 * Pure planner: DischargeFacts → the care loops one discharge creates (close
 * the loop, C3.3). No DB, no clock, no flag reads: the same facts, policies
 * and org config always give the same specs with the same spec keys, which is
 * what makes ingest idempotent on (episode_key, spec_key).
 *
 * Rules (plan §5.2 / C3.3):
 * - coverage_active: one per episode.
 * - prescription_fill: one per NEW or CHANGED active medication.
 * - prior_auth: one per non-drug order that matches a PA rule for the payer
 *   (config/prior-auth-rules.json, demo data), only when the org runs PA.
 * - followup_visit: one per visit order and per existing appointment; depends
 *   on the PA spec for the same order when one exists.
 * - referral_received: NEVER here (the worker spawns it for referral_only
 *   destinations).
 * - dme_delivery / home_health_start: one per matching order.
 * - pending_result: one per result still pending at discharge.
 * - records_to_pcp: one when the PCP is outside the discharging system.
 * - transport: one when the chart says no car AND a visit loop exists.
 * - instructions_understood: one when instructions exist AND the patient is
 *   eligible for teach-back v2.
 */
import type { DischargeFacts } from '../../common/src/discharge-facts-types';
import orderKindMap from '../../../config/ehr-order-kind-map.json';
import type { CareLoopKind } from '../../storage/src/schema';
import { validateLoopDetails } from './care-loop-details';
import { policyFor, type CareLoopPolicies } from './care-loop-policies';
import { loadPriorAuthRules, needsPriorAuth, type PriorAuthRules } from './prior-auth-rules';

export interface CareLoopOrgConfig {
  /** FEATURE_PRIOR_AUTH on for this org. */
  priorAuthEnabled: boolean;
  priorAuthRules?: PriorAuthRules;
  /** Patient eligible for teach-back v2 (ED lane, English today). */
  teachBackEligible: boolean;
  /** Diagnosis route for policy qualifiers: 'hf' | 'ed' | null. */
  diagnosisRoute?: 'hf' | 'ed' | null;
  /** Anchor when the chart has no discharge time (ISO). */
  planAt?: string;
}

export interface CareLoopSpec {
  specKey: string;
  kind: CareLoopKind;
  titleKey: string;
  titleParams: Record<string, string>;
  dueBy: string | null;
  nextCheckAt: string;
  externalRef: { resourceType: string; id: string } | null;
  dependsOnSpecKey: string | null;
  details: Record<string, unknown>;
  /** The fact that created it, e.g. `ServiceRequest/demo-a-sr-stress-test`. */
  createdFrom: string;
}

const HOUR = 3_600_000;

function addHours(iso: string, hours: number): string {
  return new Date(new Date(iso).getTime() + hours * HOUR).toISOString();
}

function refParts(ref: string): { resourceType: string; id: string } {
  const [resourceType, id] = ref.split('/');
  return { resourceType, id };
}

/** "Sacubitril/valsartan 24/26 mg tablet" → "sacubitril/valsartan". */
export function shortMedicineName(name: string): string {
  const head = name.split(/\s+\d/)[0].trim();
  return (head || name).toLowerCase();
}

function resultLabel(code: string | null, text: string): string {
  const rule = code ? orderKindMap.codes.find((c) => c.code === code) : undefined;
  return rule?.label ?? text.toLowerCase();
}

function labels(values: Record<string, string | null | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => typeof v === 'string' && v.trim())) as Record<string, string>;
}

export function planCareLoops(facts: DischargeFacts, policies: CareLoopPolicies, org: CareLoopOrgConfig): CareLoopSpec[] {
  const anchor = facts.encounter.dischargeAt ?? org.planAt;
  if (!anchor) throw new Error('planCareLoops needs a discharge time (or orgConfig.planAt)');
  const specs: CareLoopSpec[] = [];
  const routeQualifiers = org.diagnosisRoute ? [org.diagnosisRoute] : [];

  function push(spec: Omit<CareLoopSpec, 'titleKey'>): CareLoopSpec {
    const valid = validateLoopDetails(spec.kind, spec.details);
    if (!valid.ok) throw new Error(`planCareLoops built invalid details for ${spec.specKey}: ${valid.issues.join('; ')}`);
    const full = { ...spec, titleKey: `care_loop.${spec.kind}`, details: valid.details };
    specs.push(full);
    return full;
  }

  function timing(kind: CareLoopKind, qualifiers: string[] = [], dueOverride?: string | null) {
    const p = policyFor(policies, kind, qualifiers);
    return { nextCheckAt: addHours(anchor!, p.checkAfterHours), dueBy: dueOverride ?? addHours(anchor!, p.dueWithinHours) };
  }

  // coverage_active — one per episode
  push({
    specKey: 'coverage_active',
    kind: 'coverage_active',
    titleParams: labels({ place: facts.coverage?.payerName, label: facts.coverage?.planLabel }),
    ...timing('coverage_active'),
    externalRef: facts.coverage?.externalId ? refParts(facts.coverage.externalId) : null,
    dependsOnSpecKey: null,
    details: { labels: labels({ place: facts.coverage?.payerName, label: facts.coverage?.planLabel }), coverage: {} },
    createdFrom: facts.coverage?.externalId ?? facts.encounter.externalId,
  });

  // prescription_fill — new or changed, still active
  for (const med of facts.medications) {
    if (med.status !== 'active' || (med.change !== 'new' && med.change !== 'changed')) continue;
    const item = shortMedicineName(med.name);
    const l = labels({ item, place: med.pharmacy?.label });
    push({
      specKey: `prescription_fill:${med.externalId}`,
      kind: 'prescription_fill',
      titleParams: l,
      ...timing('prescription_fill', med.criticalStart ? ['critical_start'] : []),
      externalRef: refParts(med.externalId),
      dependsOnSpecKey: null,
      details: {
        labels: l,
        ...(med.pharmacy?.phone ? { counterpartPhone: med.pharmacy.phone } : {}),
        ...(med.pharmacy?.roleKey ? { counterpartRole: med.pharmacy.roleKey } : {}),
        fill: { change: med.change, criticalStart: med.criticalStart, ...(med.rxnorm ? { rxnorm: med.rxnorm } : {}) },
      },
      createdFrom: med.externalId,
    });
  }

  // orders
  const paRules = org.priorAuthRules ?? loadPriorAuthRules();
  const visitSpecs: CareLoopSpec[] = [];
  for (const order of facts.orders) {
    const performer = order.performer;
    const counterpart = {
      ...(performer?.phone ? { counterpartPhone: performer.phone } : {}),
      ...(performer?.roleKey ? { counterpartRole: performer.roleKey } : {}),
    };
    let paSpecKey: string | null = null;
    if (org.priorAuthEnabled && order.kind !== 'other') {
      const rule = needsPriorAuth(order, facts.coverage, paRules);
      if (rule) {
        const l = labels({ label: order.label, place: facts.coverage?.payerName });
        paSpecKey = push({
          specKey: `prior_auth:${order.externalId}`,
          kind: 'prior_auth',
          titleParams: l,
          ...timing('prior_auth', rule.expedited ? ['expedited'] : []),
          externalRef: refParts(order.externalId),
          dependsOnSpecKey: null,
          details: {
            labels: l,
            pa: { status: 'not_submitted', codeSystem: rule.codeSystem, code: rule.code, expedited: rule.expedited },
          },
          createdFrom: order.externalId,
        }).specKey;
      }
    }

    if (order.kind === 'referral' || order.kind === 'imaging' || order.kind === 'lab' || order.kind === 'therapy') {
      const l = labels({ label: order.label, place: performer?.label, specialty: order.specialty });
      visitSpecs.push(
        push({
          specKey: `followup_visit:${order.externalId}`,
          kind: 'followup_visit',
          titleParams: l,
          ...timing('followup_visit', routeQualifiers, order.dueBy),
          externalRef: refParts(order.externalId),
          dependsOnSpecKey: paSpecKey,
          details: {
            labels: l,
            ...counterpart,
            visit: {
              orderKind: order.kind,
              ...(order.cptOrHcpcs ?? order.code ? { code: (order.cptOrHcpcs ?? order.code)! } : {}),
              ...(order.specialty ? { specialty: order.specialty } : {}),
            },
          },
          createdFrom: order.externalId,
        })
      );
    } else if (order.kind === 'dme') {
      const l = labels({ item: order.label, place: performer?.label });
      push({
        specKey: `dme_delivery:${order.externalId}`,
        kind: 'dme_delivery',
        titleParams: l,
        ...timing('dme_delivery', [], order.dueBy),
        externalRef: refParts(order.externalId),
        dependsOnSpecKey: null,
        details: { labels: l, ...counterpart, delivery: {} },
        createdFrom: order.externalId,
      });
    } else if (order.kind === 'home_health') {
      const l = labels({ label: order.label, place: performer?.label });
      push({
        specKey: `home_health_start:${order.externalId}`,
        kind: 'home_health_start',
        titleParams: l,
        ...timing('home_health_start', [], order.dueBy),
        externalRef: refParts(order.externalId),
        dependsOnSpecKey: null,
        details: { labels: l, ...counterpart, homeHealth: {} },
        createdFrom: order.externalId,
      });
    }
  }

  // appointments already booked at discharge
  for (const appt of facts.appointments) {
    const l = labels({ label: appt.label, place: appt.location?.label });
    visitSpecs.push(
      push({
        specKey: `followup_visit:${appt.externalId}`,
        kind: 'followup_visit',
        titleParams: l,
        nextCheckAt: timing('followup_visit', routeQualifiers).nextCheckAt,
        dueBy: appt.start,
        externalRef: refParts(appt.externalId),
        dependsOnSpecKey: null,
        details: {
          labels: l,
          ...(appt.location?.phone ? { counterpartPhone: appt.location.phone } : {}),
          visit: { orderKind: 'appointment', appointmentAt: appt.start, preExisting: true },
        },
        createdFrom: appt.externalId,
      })
    );
  }

  // pending results
  for (const result of facts.pendingResults) {
    const l = labels({ label: resultLabel(result.code, result.text) });
    push({
      specKey: `pending_result:${result.externalId}`,
      kind: 'pending_result',
      titleParams: l,
      ...timing('pending_result'),
      externalRef: refParts(result.externalId),
      dependsOnSpecKey: null,
      details: { labels: l, result: { status: result.status, rereads: 0 } },
      createdFrom: result.externalId,
    });
  }

  // records to an outside PCP
  if (facts.pcp && facts.pcp.sameSystem === false) {
    const l = labels({ place: facts.pcp.label });
    push({
      specKey: `records_to_pcp:${facts.pcp.ref}`,
      kind: 'records_to_pcp',
      titleParams: l,
      ...timing('records_to_pcp'),
      externalRef: refParts(facts.pcp.ref),
      dependsOnSpecKey: null,
      details: {
        labels: l,
        ...(facts.pcp.phone ? { counterpartPhone: facts.pcp.phone } : {}),
        ...(facts.pcp.roleKey ? { counterpartRole: facts.pcp.roleKey } : {}),
        records: {},
      },
      createdFrom: facts.pcp.ref,
    });
  }

  // transport — no car and a visit to get to
  if (facts.flags.noCar && visitSpecs.length > 0) {
    const first = [...visitSpecs].sort((a, b) => (a.dueBy ?? '').localeCompare(b.dueBy ?? ''))[0];
    const l = labels({ label: first.titleParams.label });
    push({
      specKey: 'transport',
      kind: 'transport',
      titleParams: l,
      ...timing('transport', [], first.dueBy),
      externalRef: null,
      dependsOnSpecKey: null,
      details: { labels: l, ride: { forLoopSpecKey: first.specKey } },
      createdFrom: 'flags.noCar',
    });
  }

  // instructions understood (teach-back v2 patients only)
  if (facts.instructions.length > 0 && org.teachBackEligible) {
    push({
      specKey: 'instructions_understood',
      kind: 'instructions_understood',
      titleParams: {},
      ...timing('instructions_understood'),
      externalRef: refParts(facts.instructions[0].docRef),
      dependsOnSpecKey: null,
      details: { teachBack: {} },
      createdFrom: facts.instructions[0].docRef,
    });
  }

  return specs;
}

/** Deterministic episode key for loops from one EHR encounter. */
export function episodeKeyFor(connectionId: string, encounterExternalId: string): string {
  return `ehr:${connectionId}:${encounterExternalId}`;
}
