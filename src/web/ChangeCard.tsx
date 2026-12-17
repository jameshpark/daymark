import { Copy } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { Details, Diff, StaffView } from '../domain/api';
import { formatDay, formatRange } from '../domain/dates';
import {
  ABSENCE_PHRASE,
  ROLE_LABEL,
  SKILL_LABEL,
  WEEKDAY_NAMES,
  type Absence,
  type Assignment,
  type OfferStatus,
  type Role,
  type RuleCounts,
} from '../domain/model';
import { describePost, describeUsual, plural, shortName } from '../domain/text';
import { messagesText, whoToTell } from '../domain/tell';
import { datesLine, type GapNow } from './ui';

type Tone = 'add' | 'remove' | 'rule' | 'open' | 'filled';
const MARK: Record<Tone, string> = { add: '+', remove: '−', rule: '•', open: '!', filled: '✓' };

interface Line {
  key: string;
  tone: Tone;
  text: string;
  why?: string;
}

/** Routine picks shown before "Show all". */
const PICKS_SHOWN = 3;

/** How an ask's state reads on a change card. */
const ASK_STATE: Record<OfferStatus, string> = { asked: 'asked', agreed: 'said yes', declined: 'said no' };
/**
 * Whether a gap a reply raised is open now. One outside the week on screen can't be
 * checked from here, and one a preview projects isn't real until Apply.
 */
export type GapState = GapNow | 'projected';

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
  /** What else the plan says, after what needs a decision and before the routine picks. */
  notes?: string[];
  /** The ways to close the gap it leaves, right after the note that introduces them. */
  ways?: ReactNode;
  /** Monday of the week on screen, so the card can say when it reaches other weeks. */
  week?: string;
  /** A later change rewrote the same people's days, or took this one back, so its messages are no longer true. */
  outOfDate?: boolean;
}

/**
 * What one turn left open and what in it needs a decision, then the routine picks
 * it wrote, or for a preview would write. Undo lives under the composer.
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
}: Props) {
  const [expanded, setExpanded] = useState(false);
  const telling = diff ? whoToTell(diff, staff, today) : null;
  const name = (staffId: string) => {
    const person = staff.find((s) => s.id === staffId);
    return person ? shortName(person) : staffId;
  };
  const away = (a: Absence) =>
    `${name(a.staffId)} ${ABSENCE_PHRASE[a.kind]} ${formatRange(a.start, a.end)}${a.shift ? ` ${a.shift}` : ''}`;
  const outFor = (a: Assignment) =>
    diff?.absencesAdded.find((x) => x.staffId === a.staffId && x.start <= a.date && a.date <= x.end);

  // Whose booked shifts this takes away: a booking for one of them is a move, not a routine pick.
  const moved = new Set(diff?.removed.map((a) => a.staffId));
  const added = diff?.added ?? [];
  const addLine = (a: Assignment): Line => ({
    key: `+${a.id}`,
    tone: 'add',
    text: `${name(a.staffId)} on ${describePost(a)}`,
    why: a.reason,
  });
  // What needs a decision comes first: posts left open and the ways to close them, then people
  // whose booked shifts or days change, then rules and asks. Routine picks follow, a few at a time.
  const attention: Line[] = [
    ...gaps.map((g) => {
      const post = `${describePost(g)}${g.count > 1 ? ` ×${g.count}` : ''}`;
      const key = `o${g.date}${g.shift}${g.role}${g.skill}`;
      const state = gapState(g);
      if (state === 'filled') return { key, tone: 'filled' as const, text: `Filled since: ${post}` };
      if (state === 'closed') return { key, tone: 'filled' as const, text: `No longer open: ${post}` };
      const label = { open: 'Still open', unknown: 'Left open', projected: 'Would stay open' }[state];
      return { key, tone: 'open' as const, text: `${label}: ${post}`, why: g.reason };
    }),
    ...(diff?.absencesAdded ?? []).map((a) => ({ key: `a${a.id}`, tone: 'add' as const, text: away(a) })),
    ...(diff?.absencesRemoved ?? []).map((a) => ({
      key: `x${a.id}`,
      tone: 'remove' as const,
      text: away(a),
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
    ...added.filter((a) => moved.has(a.staffId)).map(addLine),
    ...(diff?.availability ?? []).map((a) => ({
      key: `u${a.staffId}`,
      tone: 'rule' as const,
      text: `${name(a.staffId)} usually: ${describeUsual(a.before) || 'no days'} → ${describeUsual(a.after) || 'no days'}`,
    })),
    ...(diff?.rules ?? []).map((r) => ({
      key: `r${r.weekday}${r.shift}${r.role}${r.from}`,
      tone: 'rule' as const,
      text: `${WEEKDAY_NAMES[r.weekday - 1]?.slice(0, 3)} ${r.shift} from ${formatDay(r.from)}: ${counts(r.role, r.before)} → ${counts(r.role, r.after)}`,
    })),
    ...(diff?.overrides ?? []).map((o) => ({
      key: `d${o.date}${o.shift}${o.role}`,
      tone: 'rule' as const,
      text: `${formatDay(o.date)} ${o.shift} only: ${o.before ? counts(o.role, o.before) : 'weekly rule'} → ${o.after ? counts(o.role, o.after) : 'weekly rule'}`,
    })),
    ...(diff?.offers ?? []).map((o) => ({
      key: `k${o.id}${o.staffId}${o.post.date}${o.post.shift}`,
      tone: 'rule' as const,
      text: `${name(o.staffId)} ${o.after ? ASK_STATE[o.after] : 'not asked'}: ${describePost(o.post)}`,
    })),
  ];
  const picks = added.filter((a) => !moved.has(a.staffId)).map(addLine);
  const shownPicks = expanded ? picks : picks.slice(0, PICKS_SHOWN);
  const dates = diff && week ? datesLine(diff, week) : null;

  const row = (line: Line) => (
    <div key={line.key} className={`line ${line.tone}`}>
      <i aria-hidden="true">{MARK[line.tone]}</i>
      <div>
        {line.text}
        {line.why && (line.tone === 'open' ? <RuledOut why={line.why} /> : <small>{line.why}</small>)}
      </div>
    </div>
  );

  // A preview shows what Apply would write first; once written, what's still open comes first.
  const open = (
    <>
      {attention.slice(0, gaps.length).map(row)}
      {notes.length > 0 && (
        <ul className="notes">
          {notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
      {ways}
    </>
  );

  return (
    <div className={preview ? 'card preview' : 'card'}>
      {preview && <div className="card-label">Preview · not saved</div>}
      {!preview && open}
      {attention.slice(gaps.length).map(row)}
      {picks.length > 0 && <div className="picks">{shownPicks.map(row)}</div>}
      {picks.length > PICKS_SHOWN && (
        <button type="button" className="more" onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show fewer picks' : `Show all ${picks.length} picks`}
        </button>
      )}
      {preview && open}
      {dates?.includes('not on screen') && <p className="dates">{dates}</p>}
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

/**
 * Why nobody could take a post, as a tally: "3 not available then, 1 out sick" reads as one
 * row per rule with its count. Any other wording shows as it is.
 */
function RuledOut({ why }: { why: string }) {
  const parts = why.split(', ').map((p) => /^(\d+) (.+)$/.exec(p));
  if (!parts.every(Boolean)) return <small>{why}</small>;
  const total = parts.reduce((n, m) => n + Number(m?.[1]), 0);
  return (
    <ul className="ruled-out" aria-label={`${total} ruled out: ${why}`}>
      <li>{total} ruled out:</li>
      {parts.map(
        (m) =>
          m && (
            <li key={m[2]}>
              <b>{m[1]}</b>
              {m[2]}
            </li>
          ),
      )}
    </ul>
  );
}

/** Who has to hear about a change, or whom to ask, and the messages to copy. The app sends nothing. */
export function Tell({
  title = 'Who to tell',
  lines,
  text,
  blocked,
  quote,
}: {
  title?: string;
  lines: string[];
  text: string;
  blocked: string | null;
  /** The lines are one message to copy, shown as it will read. */
  quote?: boolean;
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
      <ul className={quote ? 'quote' : undefined}>
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <small>Drafts, nothing is sent.</small>
    </div>
  );
}
