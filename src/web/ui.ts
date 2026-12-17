import type { ChangeView } from '../domain/api';
import { addDays, weekStartOf } from '../domain/dates';
import type { IsoDate, Role } from '../domain/model';

export const ROLE_COLOR: Record<Role, string> = { RN: 'green', LPN: 'blue', CNA: 'purple', MED_TECH: 'gold' };

/**
 * The week to show once a change lands: the week it touched when none of it is
 * on screen. Undo leaves the screen alone, so the next "Saturday" still means the
 * week the manager was looking at.
 */
export function weekToShow(change: ChangeView, shown: IsoDate): IsoDate {
  if (change.kind === 'undo') return shown;
  const { added, removed, absencesAdded, absencesRemoved } = change.diff;
  const dates = [...added, ...removed].map((a) => a.date);
  const starts = [...absencesAdded, ...absencesRemoved].map((a) => a.start);
  const touched = [...dates, ...starts].sort();
  if (touched.length === 0 || touched.some((d) => d >= shown && d <= addDays(shown, 6))) return shown;
  return weekStartOf(touched[0] ?? shown);
}
