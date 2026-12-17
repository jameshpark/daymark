import { ROLE_LABEL, type Staff } from '../../domain/model';
import { listOf } from '../../domain/text';

// Matching typed names to people: forgiving of case, accents and partial names. A typo gets a
// "did you mean", never a silent guess, because the name decides whose shift changes.

export function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      current.push(Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution));
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

type StaffMatch = { ok: true; staff: Staff } | { ok: false; reason: string };

const capitalize = (word: string) => word.replace(/\b\w/g, (c) => c.toUpperCase());

/** "maria g", as the calendar shows "Maria G.". */
const calendarName = (s: Staff) => {
  const parts = normalize(s.name).split(' ');
  return `${parts[0] ?? ''} ${parts.at(-1)?.[0] ?? ''}`;
};

/** Resolves a name as a person would say it: "Maria", "Garcia" or "Maria Garcia". */
export function resolveStaff(staff: readonly Staff[], query: string): StaffMatch {
  const q = normalize(query).replace(/'s$/, '');
  const parts = (s: Staff) => normalize(s.name).split(' ');
  const tiers: ((s: Staff) => boolean)[] = [
    (s) => normalize(s.name) === q,
    (s) => parts(s).includes(q) || calendarName(s) === q,
  ];
  for (const matches of tiers) {
    const found = staff.filter(matches);
    const [only] = found;
    if (only && found.length === 1) return { ok: true, staff: only };
    if (found.length > 1) {
      const options = found.map((s) => `${s.name} (${s.roles.map((r) => ROLE_LABEL[r]).join('/')})`);
      return { ok: false, reason: `Which ${capitalize(q)}: ${listOf(options, 'or')}?` };
    }
  }
  // Only the start of a name is a guess: the name decides whose shift changes, so it asks.
  const started = staff.filter((s) => q && parts(s).some((part) => part.startsWith(q)));
  if (started.length) {
    return {
      ok: false,
      reason: `Who is ${capitalize(q)}? Did you mean ${listOf(
        started.map((s) => s.name),
        'or',
      )}?`,
    };
  }
  const distance = (s: Staff) => Math.min(...parts(s).map((part) => editDistance(part, q)));
  const closest = Math.min(2, ...staff.map(distance));
  const near = staff.filter((s) => distance(s) <= closest).map((s) => s.name);
  const suggestion = near.length ? ` Did you mean ${listOf(near, 'or')}?` : '';
  return { ok: false, reason: `I don't know anyone named ${capitalize(q)}.${suggestion}` };
}
