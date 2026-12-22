/** Stable public CLI projection of current-session feature evidence. */
import type { SessionFeature, SessionFeatureSnapshot, SessionOperation } from '../session.js';
import type { FeatureAvailability } from '../appletv.js';

export interface FeatureRow {
  name: SessionOperation;
  availability: FeatureAvailability;
  provider: NonNullable<SessionFeature['provider']> | null;
}

export function featureRows(snapshot: SessionFeatureSnapshot, includeUnsupported: boolean): FeatureRow[] {
  const rows: FeatureRow[] = [];
  for (const name of (Object.keys(snapshot) as SessionOperation[]).sort()) {
    const feature = snapshot[name];
    if (!includeUnsupported && feature.availability === 'unsupported') continue;
    rows.push({ name, availability: feature.availability, provider: feature.provider ?? null });
  }
  return rows;
}
