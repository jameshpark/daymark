import { Undo2 } from 'lucide-react';
import { useState } from 'react';
import type { ChangeView, Details, StaffView } from '../domain/api';
import { formatDates } from '../domain/dates';
import { ABSENCE_PHRASE, ROLE_LABEL, WEEKDAY_NAMES, type Absence, type Assignment } from '../domain/model';
import { describePost } from '../domain/text';
import { shortName } from './ui';

type Tone = 'add' | 'remove' | 'rule' | 'open';
const MARK: Record<Tone, string> = { add: '+', remove: '−', rule: '±', open: '!' };

interface Line {
  key: string;
  tone: Tone;
  text: string;
  why?: string;
}

const COLLAPSED = 8;

interface Props {
  change: ChangeView | null;
  gaps: NonNullable<Details['gaps']>;
  staff: StaffView[];
  /** Set while this is the change Undo would reverse. */
  onUndo: (() => void) | null;
}

/** What one turn wrote, line by line, and what it left open. */
export function ChangeCard({ change, gaps, staff, onUndo }: Props) {
  const [expanded, setExpanded] = useState(false);
  const name = (staffId: string) => {
    const person = staff.find((s) => s.id === staffId);
    return person ? shortName(person) : staffId;
  };
  const away = (a: Absence) =>
    `${name(a.staffId)} ${ABSENCE_PHRASE[a.kind]} ${formatDates([a.start, a.end])}`;
  const diff = change?.diff;
  const outFor = (a: Assignment) =>
    diff?.absencesAdded.find((x) => x.staffId === a.staffId && x.start <= a.date && a.date <= x.end);

  const lines: Line[] = [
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
    ...gaps.map((g) => ({
      key: `o${g.date}${g.shift}${g.role}${g.skill}`,
      tone: 'open' as const,
      text: `Still open: ${describePost(g)}${g.count > 1 ? ` ×${g.count}` : ''}`,
      why: g.reason,
    })),
  ];
  const shown = expanded ? lines : lines.slice(0, COLLAPSED);

  return (
    <div className="card">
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
      {onUndo && change && (
        <button type="button" className="undo" aria-label={`Undo: ${change.summary}`} onClick={onUndo}>
          <Undo2 size={14} /> Undo this change
        </button>
      )}
    </div>
  );
}
