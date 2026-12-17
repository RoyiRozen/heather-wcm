export type PathwayMinuteStandard = {
  kind: string;
  minutes: number;
  reviewedBy: string | null;
  reviewedAt: string | null;
};

export type PathwayScoreboardInput = {
  now: Date;
  weekStart: Date;
  patientsOnPathway: number;
  needHumanToday: number;
  contactedWithin24h: { num: number; den: number };
  resolvedZeroTouch: { num: number; den: number };
  escalations: {
    emergency: number;
    urgent: number;
    moderate: number;
    reviewed: number;
    clinicallyWarrantedTrueCount: number;
  };
  followUpKept: { num: number; den: number };
  minuteStandards: PathwayMinuteStandard[];
  actionRows: Array<{ kind: string }>;
};

function percentage(num: number, den: number): number | null {
  // All scoreboard percentages use the 0–100 convention without rounding.
  return den === 0 ? null : (num / den) * 100;
}

export function computePathwayScoreboard(input: PathwayScoreboardInput): {
  header: { patientsOnPathway: number; needHumanToday: number };
  tiles: {
    contactedWithin24h: { num: number; den: number; pct: number | null };
    resolvedZeroTouch: { num: number; den: number; pct: number | null };
    escalations: {
      emergency: number;
      urgent: number;
      moderate: number;
      precisionPct: number | null;
      reviewed: number;
    };
    followUpKept: { num: number; den: number; pct: number | null };
    minutesSaved: { minutes: number; estimated: true; unreviewedKindsIgnored: string[] };
  };
  definitions: Record<
    'contactedWithin24h' | 'resolvedZeroTouch' | 'escalations' | 'followUpKept' | 'minutesSaved',
    string
  >;
} {
  const standardsByKind = new Map(input.minuteStandards.map((standard) => [standard.kind, standard]));
  const unreviewedKindsIgnored = new Set<string>();
  let minutes = 0;

  for (const action of input.actionRows) {
    const standard = standardsByKind.get(action.kind);
    if (!standard) continue;
    if (!standard.reviewedBy) {
      unreviewedKindsIgnored.add(action.kind);
      continue;
    }
    minutes += standard.minutes;
  }

  return {
    header: {
      patientsOnPathway: input.patientsOnPathway,
      needHumanToday: input.needHumanToday,
    },
    tiles: {
      contactedWithin24h: {
        ...input.contactedWithin24h,
        pct: percentage(input.contactedWithin24h.num, input.contactedWithin24h.den),
      },
      resolvedZeroTouch: {
        ...input.resolvedZeroTouch,
        pct: percentage(input.resolvedZeroTouch.num, input.resolvedZeroTouch.den),
      },
      escalations: {
        emergency: input.escalations.emergency,
        urgent: input.escalations.urgent,
        moderate: input.escalations.moderate,
        precisionPct: percentage(
          input.escalations.clinicallyWarrantedTrueCount,
          input.escalations.reviewed
        ),
        reviewed: input.escalations.reviewed,
      },
      followUpKept: {
        ...input.followUpKept,
        pct: percentage(input.followUpKept.num, input.followUpKept.den),
      },
      minutesSaved: {
        minutes,
        estimated: true,
        unreviewedKindsIgnored: [...unreviewedKindsIgnored],
      },
    },
    definitions: {
      contactedWithin24h:
        'Patients with a reached call or an answered SMS within 24h of protocol start, divided by patients started this week.',
      resolvedZeroTouch:
        'Patients whose issue was identified and resolved without a human touch, per the resolution ledger.',
      escalations:
        'Escalations this week by tier (emergency/urgent/moderate); precision is the share of reviewed escalations labeled clinically warranted.',
      followUpKept:
        'Follow-up requirements marked attended, divided by requirements due this week.',
      minutesSaved:
        "Estimated minutes saved this week from Heather's actions, using per-action-kind minute standards; unreviewed standards count as zero. Labeled estimated until a site validates the standards.",
    },
  };
}
