import { formatShift, formatWeekdays } from './dates';
import {
  ABSENCE_LABEL,
  postLabel,
  SHIFTS,
  type Absence,
  type Post,
  type Shift,
  type Staff,
  type UsualShift,
} from './model';

const SHIFT_PLURAL: Record<Shift, string> = { day: 'days', evening: 'evenings', night: 'nights' };

/** "Days and evenings, Mon – Sat; nights, every day" */
export function describeUsual(windows: readonly UsualShift[]): string {
  const byDays = new Map<string, Shift[]>();
  for (const shift of SHIFTS) {
    const days = formatWeekdays(windows.filter((w) => w.shift === shift).map((w) => w.weekday));
    if (days) byDays.set(days, [...(byDays.get(days) ?? []), shift]);
  }
  const text = [...byDays]
    .map(([days, shifts]) => `${listOf(shifts.map((s) => SHIFT_PLURAL[s]))}, ${days}`)
    .join('; ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "1 shift", "3 shifts". */
export function plural(count: number, noun: string, many = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : many}`;
}

/** "Ana", "Ana and Bo", "Ana, Bo and Cy". */
export function listOf(items: readonly string[], conjunction = 'and'): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} ${conjunction} ${items.at(-1)}`;
}

/** "Sat Dec 19 day CNA · memory care" */
export function describePost(post: Post): string {
  return `${formatShift(post.date, post.shift)} ${postLabel(post)}`;
}

/** "Maria G." fits a position card at laptop width. */
export function shortName(staff: Pick<Staff, 'name'>): string {
  const [first, last] = staff.name.split(' ');
  return last ? `${first} ${last[0]}.` : staff.name;
}

/** "PTO", or "Unavailable (day)" for leave from one shift. */
export function absenceLabel(a: Pick<Absence, 'kind' | 'shift'>): string {
  return `${ABSENCE_LABEL[a.kind]}${a.shift ? ` (${a.shift})` : ''}`;
}
