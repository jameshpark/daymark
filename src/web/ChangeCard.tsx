import { Copy } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { Details, Diff, StaffView } from '../domain/api';
import {
  addDays,
  formatDates,
  formatDay,
  formatRange,
  formatWeek,
  runsOf,
  weekStartOf,
} from '../domain/dates';
import {
  ABSENCE_PHRASE,
  ROLE_LABEL,
  SKILL_LABEL,
  WEEKDAY_NAMES,
  type Absence,
  type Assignment,
  type Role,
  type RuleCounts,
} from '../domain/model';
import { describePost, describeUsual, plural, shortName } from '../domain/text';
import { messagesText, whoToTell } from '../domain/tell';

type Tone = 'add' | 'remove' | 'rule' | 'open' | 'filled';
const MARK: Record<Tone, string> = { add: '+', remove: '−', rule: '±', open: '!', filled: '✓' };

interface Line {
  key: string;
  tone: Tone;
  text: string;
  why?: string;
}

const COLLAPSED = 8;

/**
 * Whether a gap a reply raised is open now. One outside the week on screen can't be
 * checked from here, and one a preview projects isn't real until Apply.
 */
export type GapState = 'open' | 'filled' | 'removed' | 'unknown' | 'projected';

/** "2 CNAs, 1 memory care". */
const counts = (role: Role, c: RuleCounts) =>
  `${plural(c.total, ROLE_LABEL[role])}${c.skill && c.skilled ? `, ${c.skilled} ${SKILL_LABEL[c.skill]}` : ''}`;

interface Props {
  diff: Diff | null;
  gaps: NonNullable<Details['gaps']>;
  staff: StaffView[];
  today: string;
  /** Whether the gap is open now, so a line can say a later change filled it, or only what it was then. */
  gapState: (gap: Props['gaps'][number]) => GapState;
  /** A change not written yet: its gaps are projected, and its messages can't be copied until Apply. */
  preview?: boolean;
  /** What else the plan says, after its lines. */
  notes?: string[];
  /** The ways to close the gap it leaves, right after the note that introduces them. */
  ways?: ReactNode;
  /** Monday of the week on screen, so the card can say when it reaches other weeks. */
  week?: string;
  /** A later change rewrote the same people's days, or took this one back, so its messages are no longer true. */
  outOfDate?: boolean;
  /** Weeks an undo left empty: nobody was told about the shifts it took away there. */
  unannounced?: string[] | undefined;
}

/**
 * What one turn left open, then what it wrote, line by line, or for a preview
 * what it would write. Undo lives under the composer.
 */
export function ChangeCard({
  diff,
  gaps,
  staff,
  today,
  gapState,
  preview,
  notes = [],
  ways,
  week,
  outOfDate,
  unannounced,
}: Props) {
  const [expanded, setExpanded] = useState(false);
  const telling = diff ? whoToTell(diff, staff, today, unannounced) : null;
  const name = (staffId: string) => {
    const person = staff.find((s) => s.id === staffId);
    return person ? shortName(person) : staffId;
  };
  const away = (a: Absence) => `${name(a.staffId)} ${ABSENCE_PHRASE[a.kind]} ${formatRange(a.start, a.end)}`;
  const outFor = (a: Assignment) =>
    diff?.absencesAdded.find((x) => x.staffId === a.staffId && x.start <= a.date && a.date <= x.end);

  const lines: Line[] = [
    ...gaps.map((g) => {
      const post = `${describePost(g)}${g.count > 1 ? ` ×${g.count}` : ''}`;
      const key = `o${g.date}${g.shift}${g.role}${g.skill}`;
      const state = gapState(g);
      if (state === 'filled') return { key, tone: 'filled' as const, text: `Filled since: ${post}` };
      if (state === 'removed')
        return { key, tone: 'filled' as const, text: `Requirement removed since: ${post}` };
      const label = { open: 'Still open', unknown: 'Left open', projected: 'Would stay open' }[state];
      return {
        key,
        tone: 'open' as const,
        text: `${label}: ${post}`,
        why: g.reason,
      };
    }),
    ...(diff?.absencesAdded ?? []).map((a) => ({ key: `a${a.id}`, tone: 'add' as const, text: away(a) })),
    ...(diff?.absencesRemoved ?? []).map((a) => ({
      key: `x${a.id}`,
      tone: 'remove' as const,
      text: away(a),
    })),
    ...(diff?.rules ?? []).map((r) => ({
      key: `r${r.weekday}${r.shift}${r.role}${r.from}`,
      tone: 'rule' as const,
      text: `${WEEKDAY_NAMES[r.weekday - 1]?.slice(0, 3)} ${r.shift} from ${formatDay(r.from)}: ${counts(r.role, r.before)} → ${counts(r.role, r.after)}`,
    })),
    ...(diff?.availability ?? []).map((a) => ({
      key: `u${a.staffId}`,
      tone: 'rule' as const,
      text: `${name(a.staffId)} usually: ${describeUsual(a.before) || 'no days'} → ${describeUsual(a.after) || 'no days'}`,
    })),
    ...(diff?.removed ?? []).map((a) => {
      const out = outFor(a);
      return {
        key: `-${a.id}`,
        tone: 'remove' as const,
        text: `${name(a.staffId)} off ${describePost(a)}`,
        why: out && ABSENCE_PHRASE[out.kind],
      };
    }),
    ...(diff?.added ?? []).map((a) => ({
      key: `+${a.id}`,
      tone: 'add' as const,
      text: `${name(a.staffId)} on ${describePost(a)}`,
      why: a.reason,
    })),
  ];
  const shown = expanded ? lines : lines.slice(0, COLLAPSED);
  const dates = diff && week ? reach(diff, week) : null;

  return (
    <div className={preview ? 'card preview' : 'card'}>
      {shown.map((line) => (
        <div key={line.key} className={`line ${line.tone}`}>
          <i>{MARK[line.tone]}</i>
          <div>
            {line.text}
            {line.why && <small>{line.why}</small>}
          </div>
        </div>
      ))}
      {lines.length > COLLAPSED && (
        <button type="button" className="more" onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show less' : `Show all ${lines.length} lines`}
        </button>
      )}
      {notes.length > 0 && (
        <ul className="notes">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
      {ways}
      {dates && <p className="dates">{dates}</p>}
      {telling && telling.notices.length > 0 && (
        <Tell
          lines={telling.summary ? [telling.summary] : telling.notices.map((n) => n.line)}
          text={messagesText(telling.notices, staff)}
          blocked={preview ? 'Copy once applied' : outOfDate ? 'Out of date' : null}
        />
      )}
    </div>
  );
}

/** The days a change touches, and the other weeks among them, which the calendar isn't showing. */
function reach(diff: Diff, week: string): string | null {
  const days = [
    ...diff.added.map((a) => a.date),
    ...diff.removed.map((a) => a.date),
    ...[...diff.absencesAdded, ...diff.absencesRemoved].flatMap(({ start, end }) => {
      const span: string[] = [];
      for (let d = start; d <= end; d = addDays(d, 1)) span.push(d);
      return span;
    }),
  ];
  const dated = [...new Set(days)].sort();
  const [first, last] = [dated[0], dated.at(-1)];
  if (!first || !last) return null;
  const others = [...new Set(dated.map(weekStartOf))].filter((w) => w !== week);
  const when = runsOf(dated).length > 3 ? formatRange(first, last) : formatDates(dated);
  return others.length
    ? `Dates: ${when}, including the week of ${others.map(formatWeek).join(' and ')}, not on screen`
    : `Dates: ${when}`;
}

/** Who has to hear about a change, or whom to ask, and the messages to copy. The app sends nothing. */
export function Tell({
  title = 'Who to tell',
  lines,
  text,
  blocked,
}: {
  title?: string;
  lines: string[];
  text: string;
  blocked: string | null;
}) {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => setCopied('yes'),
      () => setCopied('failed'),
    );
  return (
    <div className="tell">
      <div>
        <b>{title}</b>
        <button type="button" onClick={copy} disabled={!!blocked}>
          <Copy size={13} />
          {blocked ?? (copied === 'yes' ? 'Copied' : copied === 'failed' ? 'Couldn’t copy' : 'Copy messages')}
        </button>
      </div>
      <ul>
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <small>Drafts, nothing is sent.</small>
    </div>
  );
}
