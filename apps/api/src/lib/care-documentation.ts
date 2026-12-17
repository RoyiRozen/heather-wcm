import type { EpisodeItem, EpisodeSummary } from './ed-episode';

function plain(value: string): string {
  return value.replace(/#/g, '').replace(/[*_`-]/g, ' ').replace(/\s+/g, ' ').trim();
}

function when(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
}

function refKey(item: Pick<EpisodeItem, 'refType' | 'refId'>): string | null {
  return item.refType && item.refId ? `${item.refType}:${item.refId}` : null;
}

export function buildEpisodeDocumentationSnippet(
  episode: EpisodeSummary,
  escalation?: { level: string; createdAt: Date | string; reviewedAt?: Date | string | null }
): string {
  const label = plain(episode.patientLabel);
  const paragraphs: string[] = [];

  for (const day of episode.days) {
    const foundByRef = new Map(
      day.found
        .map((item) => [refKey(item), item] as const)
        .filter((entry): entry is [string, EpisodeItem] => entry[0] !== null)
    );

    for (const action of day.heatherDid) {
      if (action.outcome !== 'verified' && action.outcome !== 'done') continue;
      const found = (refKey(action) && foundByRef.get(refKey(action)!)) ?? day.found[0];
      if (!found) continue;
      paragraphs.push(
        `${label}: Found ${plain(found.summary)} at ${when(found.at)}. ` +
          `Heather did ${plain(action.summary)} at ${when(action.at)}. ` +
          `Verified ${plain(action.verification ?? action.outcome)} at ${when(action.at)}.`
      );
    }

    for (const handoff of day.handedOff) {
      if (!handoff.promiseKeptAt) continue;
      const key = handoff.refType && handoff.refId ? `${handoff.refType}:${handoff.refId}` : null;
      const found = (key && foundByRef.get(key)) ?? day.found[0];
      if (!found) continue;
      paragraphs.push(
        `${label}: Found ${plain(found.summary)} at ${when(found.at)}. ` +
          `Heather did ${plain(handoff.summary)} at ${when(handoff.at)}. ` +
          `Verified the patient promise was kept at ${when(handoff.promiseKeptAt)}.`
      );
    }
  }

  if (escalation) {
    const reviewed = escalation.reviewedAt
      ? ` and reviewed at ${when(escalation.reviewedAt)}`
      : ' and has not yet been reviewed';
    paragraphs.push(
      `${label}: Escalation level ${plain(escalation.level)} was raised at ${when(escalation.createdAt)}${reviewed}.`
    );
  }

  return paragraphs.join('\n\n');
}
