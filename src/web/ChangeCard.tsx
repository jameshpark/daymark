import { useState, type ReactNode } from 'react';
import type { Details, Diff, StaffView } from '../domain/api';
import { formatDates } from '../domain/dates';
import { ABSENCE_PHRASE, ROLE_LABEL, WEEKDAY_NAMES, type Absence, type Assignment } from '../domain/model';
import { describePost } from '../domain/text';
import { shortName } from './ui';

type Tone = 'add' | 'remove' | 'rule' | 'open' | 'filled';
const MARK: Record<Tone, string> = { add: '+', remove: '−', rule: '±', open: '!', filled: '✓' };

interface Line {
  key: string;
  tone: Tone;
  text: string;
  why?: string;
}

const COLLAPSED = 8;

interface Props {
  diff: Diff | null;
  gaps: NonNullable<Details['gaps']>;
  staff: StaffView[];
  /** False once a later change filled the gap; the line then says so instead of raising it. */
  stillOpen: (gap: Props['gaps'][number]) => boolean;
  /** Set on a change that hasn't been written: the card says so and carries its Apply. */
  preview?: { status: ReactNode; action: ReactNode };
}

/**
 * What one turn left open, then what it wrote, line by line, or for a preview
 * what it would write. Undo lives under the composer.
 */
export function ChangeCard({ diff, gaps, staff, stillOpen, preview }: Props) {
  const [expanded, setExpanded] = useState(false);
  const name = (staffId: string) => {
    const person = staff.find((s) => s.id === staffId);
    return person ? shortName(person) : staffId;
  };
  const away = (a: Absence) =>
    `${name(a.staffId)} ${ABSENCE_PHRASE[a.kind]} ${formatDates([a.start, a.end])}`;
  const outFor = (a: Assignment) =>
    diff?.absencesAdded.find((x) => x.staffId === a.staffId && x.start <= a.date && a.date <= x.end);

  const lines: Line[] = [
    ...gaps.map((g) => {
      const post = `${describePost(g)}${g.count > 1 ? ` ×${g.count}` : ''}`;
      return stillOpen(g)
        ? {
            key: `o${g.date}${g.shift}${g.role}${g.skill}`,
            tone: 'open' as const,
            text: `Still open: ${post}`,
            why: g.reason,
          }
        : {
            key: `o${g.date}${g.shift}${g.role}${g.skill}`,
            tone: 'filled' as const,
            text: `Filled since: ${post}`,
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
      text: `${WEEKDAY_NAMES[r.weekday - 1]?.slice(0, 3)} ${r.shift} ${ROLE_LABEL[r.role]}: ${r.before.total} → ${r.after.total}`,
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
      {preview?.action}
    </div>
  );
}
