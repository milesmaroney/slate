import type { Measure } from '../../shared/insights/burndown';
import { Segmented } from './Segmented';

const OPTIONS: { id: Measure; label: string }[] = [
  { id: 'count', label: 'Count' },
  { id: 'points', label: 'Points' },
];

/** Count or Points (spec §2.6). Shown only where some issue has an estimate (the caller decides). */
export function MeasureToggle({ value, onChange, className = '' }: { value: Measure; onChange(m: Measure): void; className?: string }) {
  return <Segmented label="Measure" options={OPTIONS} value={value} onChange={onChange} className={className} />;
}
