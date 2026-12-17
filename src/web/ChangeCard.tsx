import { Copy } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { Details, Diff, StaffView } from '../domain/api';
import { formatRange } from '../domain/dates';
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
import { describePost, plural, shortName } from '../domain/text';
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

/** Whether a gap a reply raised is open now. One outside the week on screen can't be checked from here. */
export type GapState = 'open' | 'filled' | 'removed' | 'unknown';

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
  /** Set on a change that hasn't been written: the card says so and carries its Apply. */
  preview?: { status: ReactNode; action: ReactNode };
}

/**
 * What one turn left open, then what it wrote, line by line, or for a preview
 * what it would write. Undo lives under the composer.
 */
export function ChangeCard({ diff, gaps, staff, today, gapState, preview }: Props) {
  const [expanded, setExpanded] = useState(false);
  const telling = diff && !preview ? whoToTell(diff, staff, today) : null;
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
      return {
        key,
        tone: 'open' as const,
        text: `${state === 'open' ? 'Still open' : 'Left open'}: ${post}`,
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
      key: `r${r.weekday}${r.shift}${r.role}`,
      tone: 'rule' as const,
      text: `${WEEKDAY_NAMES[r.weekday - 1]?.slice(0, 3)} ${r.shift}: ${counts(r.role, r.before)} → ${counts(r.role, r.after)}`,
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

  return (
    <div className={preview ? 'card preview' : 'card'}>
      {preview && <div className="status">{preview.status}</div>}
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
      {telling && telling.notices.length > 0 && (
        <Tell
          lines={telling.summary ? [telling.summary] : telling.notices.map((n) => n.line)}
          text={messagesText(telling.notices, staff)}
        />
      )}
      {preview?.action}
    </div>
  );
}

/** Who has to hear about a change, and their messages to copy. The app sends nothing. */
function Tell({ lines, text }: { lines: string[]; text: string }) {
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => setCopied('yes'),
      () => setCopied('failed'),
    );
  return (
    <div className="tell">
      <div>
        <b>Who to tell</b>
        <button type="button" onClick={copy}>
          <Copy size={13} />
          {copied === 'yes' ? 'Copied' : copied === 'failed' ? 'Couldn’t copy' : 'Copy messages'}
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
