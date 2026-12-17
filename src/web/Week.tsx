import {
  BadgeCheck,
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Lock,
  MessageSquarePlus,
  MoonStar,
  Plane,
  Plus,
  Sun,
  Sunset,
} from 'lucide-react';
import { useState } from 'react';
import type { CellView, ChangeView, Diff, ScheduleView } from '../domain/api';
import { dayName, formatDay, weekDates } from '../domain/dates';
import {
  ROLES,
  ROLE_LABEL,
  SHIFTS,
  SHIFT_INFO,
  SKILL_LABEL,
  postLabel,
  type Assignment,
  type IsoDate,
  type Post,
} from '../domain/model';
import type { Focus } from './Inspector';
import { absenceLabel, plural, shortName } from '../domain/text';
import { firstChanged, ROLE_COLOR } from './ui';

const SHIFT_ICON = { day: Sun, evening: Sunset, night: MoonStar };
const FILTERS = ['all', 'open', ...ROLES] as const;
type Filter = (typeof FILTERS)[number];
const FILTER_LABEL: Record<Filter, string> = { all: 'All roles', open: 'Open shifts', ...ROLE_LABEL };

const month = (date: IsoDate) =>
  new Date(`${date}T00:00:00Z`).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });

/** "December 14 – 20" and "2026": a phone drops the year. */
function period(week: IsoDate): [range: string, year: string] {
  const end = weekDates(week)[6] ?? week;
  const to = `${month(end) === month(week) ? '' : `${month(end)} `}${Number(end.slice(8))}`;
  return [`${month(week)} ${Number(week.slice(8))} – ${to}`, end.slice(0, 4)];
}

interface Props {
  schedule: ScheduleView;
  /** The change this tab just made: its people glow and the people it removed show struck through. */
  lastChange: ChangeView | null;
  /** The preview waiting for Apply: who it would add, dashed, and who it would take off, struck through. */
  proposed: Diff | null;
  onWeek: (week: IsoDate) => void;
  onInspect: (focus: Focus) => void;
  /** Puts a command in the chat box. */
  onDraft: (text: string) => void;
}

export function Week({ schedule, lastChange, proposed, onWeek, onInspect, onDraft }: Props) {
  const [filter, setFilter] = useState<Filter>('all');
  // Many posts have no direct backup on a lean roster, so the mark waits until asked for.
  const [showThin, setShowThin] = useState(false);
  const [picked, setPicked] = useState<{ day: IsoDate; change: number | undefined }>();
  const days = weekDates(schedule.week);
  // Phones show one day. A new change moves the picker to the first day it touched.
  const selected =
    (picked?.change === lastChange?.id && days.find((d) => d === picked?.day)) ||
    firstChanged(lastChange, days) ||
    days.find((d) => d === schedule.today) ||
    schedule.week;
  const staff = new Map(schedule.staff.map((s) => [s.id, s]));
  // Demand comes from the rules on each date, so a past day short of its rule still counts as short.
  const total = schedule.cells.reduce((n, c) => n + c.required, 0);
  const filled = schedule.cells.reduce((n, c) => n + c.assigned.length - c.over, 0);
  const open = schedule.cells.reduce((n, c) => n + c.openSkilled + c.openGeneral, 0);
  // What shifts already worked went without: history, not something to fill.
  const missed = schedule.cells.reduce((n, c) => n + c.missed, 0);
  const thin = new Set(schedule.cells.flatMap((c) => c.noBackup));
  const recorded = schedule.cells.reduce((n, c) => n + c.assigned.length, 0);
  const percent = total ? Math.round((100 * filled) / total) : 100;
  const [range, year] = period(schedule.week);
  // A week with nothing on it yet, unless a preview is about to fill it.
  const draft = !schedule.closed && total > 0 && filled === 0 && !proposed?.added.length;
  // New assignments land one after another, in calendar order.
  const landing = new Map(
    [...(lastChange?.diff.added ?? [])]
      .sort((a, b) => a.date.localeCompare(b.date) || SHIFTS.indexOf(a.shift) - SHIFTS.indexOf(b.shift))
      .map((a, i) => [a.id, i]),
  );
  const newAbsences = new Set(lastChange?.diff.absencesAdded.map((a) => a.id));
  const working = new Set(
    schedule.cells.flatMap((c) => c.assigned.map((a) => `${a.staffId} ${a.date} ${a.shift}`)),
  );
  const ghosts = (lastChange?.diff.removed ?? []).filter(
    (a) => !working.has(`${a.staffId} ${a.date} ${a.shift}`),
  );
  const leaving = new Set(proposed?.removed.map((a) => a.id));
  const nameOf = (staffId: string) => shortName(staff.get(staffId) ?? { name: staffId });

  const dayClass = (base: string, date: IsoDate) =>
    [
      base,
      date === schedule.today && 'today',
      date < schedule.today && 'past',
      date === selected && 'selected',
    ]
      .filter(Boolean)
      .join(' ');

  const visible = (c: CellView) =>
    filter === 'all' || filter === c.role || (filter === 'open' && c.openSkilled + c.openGeneral > 0);

  return (
    <section className="calendar">
      <div className="heading">
        <div>
          <div className="eyebrow">
            <CalendarDays size={15} /> Weekly schedule
            {schedule.closed && (
              <span className="chip">
                <Lock size={11} /> Closed week
              </span>
            )}
          </div>
          <div className="period">
            <h1>
              {range}
              <span>, {year}</span>
            </h1>
            <button
              type="button"
              aria-label="Previous week"
              disabled={!schedule.prevWeek}
              onClick={() => schedule.prevWeek && onWeek(schedule.prevWeek)}
            >
              <ChevronLeft size={18} />
            </button>
            <button
              type="button"
              aria-label="Next week"
              disabled={!schedule.nextWeek}
              onClick={() => schedule.nextWeek && onWeek(schedule.nextWeek)}
            >
              <ChevronRight size={18} />
            </button>
          </div>
        </div>
        {schedule.closed ? (
          // A closed week is a record: it says what was worked, not whether demand was met.
          <div className="coverage record">
            <div>
              <b>{recorded} recorded</b>
              <span>
                <Lock size={13} /> As worked
              </span>
            </div>
          </div>
        ) : (
          <div className={open ? 'coverage' : 'coverage full'}>
            <div className="ring">
              <svg viewBox="0 0 44 44" aria-hidden="true">
                <circle cx="22" cy="22" r="19" />
                <circle
                  cx="22"
                  cy="22"
                  r="19"
                  pathLength="100"
                  strokeDasharray="100"
                  strokeDashoffset={100 - percent}
                  strokeLinecap={percent ? 'round' : 'butt'}
                />
              </svg>
              <span>{percent}%</span>
            </div>
            <div>
              <b key={open}>
                {filled} of {total} filled
              </b>
              <span className={open ? 'warning' : ''}>
                {open ? <CircleAlert size={13} /> : <Check size={13} />}
                {open ? `${open} open` : missed ? 'No remaining openings' : 'Fully staffed'}
                {missed > 0 && (
                  <em title="Shifts already worked that went short of their rule">
                    · {plural(missed, 'post')} went unfilled
                  </em>
                )}
                {schedule.removed > 0 && (
                  <em title="Taken away by a rule change this week, not filled">
                    · {plural(schedule.removed, 'post')} no longer required
                  </em>
                )}
                {showThin && thin.size > 0 && (
                  <em title="Nobody else could take these without asking">· {thin.size} with no backup</em>
                )}
              </span>
            </div>
          </div>
        )}
      </div>

      <div className={draft ? 'sheet draft' : 'sheet'}>
        <div className="toolbar">
          <div className="legend">
            {ROLES.map((role) => (
              <span key={role}>
                <i className={ROLE_COLOR[role]} />
                {ROLE_LABEL[role]}
              </span>
            ))}
            {thin.size > 0 && (
              <button
                type="button"
                className="backup"
                aria-pressed={showThin}
                title="Mark posts nobody else could take without asking"
                onClick={() => setShowThin(!showThin)}
              >
                <i />
                Show posts with no backup
              </button>
            )}
          </div>
          <select
            aria-label="Filter positions"
            value={filter}
            onChange={(e) => setFilter(FILTERS.find((f) => f === e.target.value) ?? 'all')}
          >
            {FILTERS.map((f) => (
              <option key={f} value={f}>
                {FILTER_LABEL[f]}
              </option>
            ))}
          </select>
        </div>

        {draft && (
          <div className="draft-note">
            <p>
              <b>Nothing is scheduled yet.</b> Ask for a fill and every pick comes with its reason.
            </p>
            <button type="button" onClick={() => onDraft('Fill all open shifts')}>
              <MessageSquarePlus size={14} /> Ask to fill this week
            </button>
          </div>
        )}

        <div className="grid" key={schedule.week}>
          <div className="corner">Shift</div>
          {days.map((date) => (
            <div
              key={date}
              className={dayClass('date', date)}
              aria-current={date === schedule.today ? 'date' : undefined}
            >
              <span>{dayName(date).slice(0, 3)}</span>
              <b>{Number(date.slice(8))}</b>
              <button
                type="button"
                aria-label={formatDay(date)}
                aria-pressed={date === selected}
                onClick={() => setPicked({ day: date, change: lastChange?.id })}
              />
              {schedule.cells.some((c) => c.date === date && c.openSkilled + c.openGeneral > 0) && (
                <i className="gap-dot" title="Open shifts" />
              )}
            </div>
          ))}

          {SHIFTS.map((shift) => {
            const Icon = SHIFT_ICON[shift];
            return (
              <div key={shift} className="row">
                <div className={`shift ${shift}`}>
                  <Icon size={21} />
                  <b>{SHIFT_INFO[shift].label}</b>
                  <span>{SHIFT_INFO[shift].hours}</span>
                </div>
                {days.map((date) => {
                  const cells = schedule.cells.filter(
                    (c) => c.date === date && c.shift === shift && visible(c),
                  );
                  const slots = cells.flatMap((c) => positions(c, filter === 'open', schedule.closed));
                  // The preview's picks sit in the open slots they'd fill; any beyond those, including posts
                  // the preview itself adds, show after.
                  const incoming = (proposed?.added ?? []).filter(
                    (a) =>
                      a.date === date &&
                      a.shift === shift &&
                      (filter === 'all' || filter === a.role || cells.some((c) => c.role === a.role)),
                  );
                  const into = new Map<string, Assignment>();
                  for (const slot of slots.filter((s) => !s.holder)) {
                    const pick = incoming.find(
                      (a) =>
                        ![...into.values()].includes(a) &&
                        a.role === slot.post.role &&
                        (slot.post.skill === null || a.skill === slot.post.skill),
                    );
                    if (pick) into.set(slot.key, pick);
                  }
                  const extra = incoming.filter((a) => ![...into.values()].includes(a));
                  return (
                    <div key={date} className={dayClass('cell', date)}>
                      {slots.map((p) => {
                        const pick = into.get(p.key);
                        return (
                          <Position
                            key={p.key}
                            post={p.post}
                            holder={p.holder}
                            name={p.holder ? nameOf(p.holder.staffId) : pick ? nameOf(pick.staffId) : null}
                            proposed={!!pick}
                            landing={p.holder ? landing.get(p.holder.id) : undefined}
                            thin={showThin && !!p.holder && thin.has(p.holder.id)}
                            leaving={!!p.holder && leaving.has(p.holder.id)}
                            onClick={() =>
                              onInspect({ post: p.post, holder: p.holder, ...(pick && { proposed: pick }) })
                            }
                          />
                        );
                      })}
                      {ghosts
                        .filter(
                          (g) => g.date === date && g.shift === shift && cells.some((c) => c.role === g.role),
                        )
                        .map((g) => (
                          <span
                            key={g.id}
                            className={`ghost ${ROLE_COLOR[g.role]}`}
                            title="Removed by the last change"
                          >
                            {nameOf(g.staffId)}
                            <small>{ROLE_LABEL[g.role]}</small>
                          </span>
                        ))}
                      {extra.map((a) => (
                        <span
                          key={`p${a.id}`}
                          className={`ghost proposed ${ROLE_COLOR[a.role]}`}
                          title="Proposed: not on the schedule until you apply"
                        >
                          {nameOf(a.staffId)}
                          <small>Proposed</small>
                        </span>
                      ))}
                      {cells
                        .filter((c) => c.over > 0 && !c.settled)
                        .map((c) => (
                          <span key={c.role} className="over" title="Booked beyond the coverage rule">
                            +{c.over} {ROLE_LABEL[c.role]} over
                          </span>
                        ))}
                      {cells.length === 0 && extra.length === 0 && <span className="blank">–</span>}
                    </div>
                  );
                })}
              </div>
            );
          })}

          <div className="row away">
            <div className="shift">
              <Plane size={19} />
              <b>Away</b>
            </div>
            {days.map((date) => (
              <div key={date} className={dayClass('cell', date)}>
                {schedule.absences
                  .filter((a) => a.start <= date && date <= a.end)
                  .map((a) => (
                    <span
                      key={a.id}
                      className={`absence ${a.kind} ${newAbsences.has(a.id) ? 'changed' : ''}`}
                      title={`${staff.get(a.staffId)?.name}: ${absenceLabel(a)}`}
                    >
                      {nameOf(a.staffId)}
                      <small>{absenceLabel(a)}</small>
                    </span>
                  ))}
                {(proposed?.absencesAdded ?? [])
                  .filter((a) => a.start <= date && date <= a.end)
                  .map((a) => (
                    <span
                      key={`p${a.id}`}
                      className="ghost proposed away-ghost"
                      title="Proposed: not on the schedule until you apply"
                    >
                      {nameOf(a.staffId)}
                      <small>{absenceLabel(a)}?</small>
                    </span>
                  ))}
              </div>
            ))}
          </div>
        </div>
      </div>
      <footer>
        <BadgeCheck size={15} /> Certification required <span /> Select any position for details
      </footer>
    </section>
  );
}

interface Slot {
  key: string;
  post: Post;
  holder: Assignment | null;
}

/** People first, then each open position, so a cell keeps the same footprint as it fills. */
function positions(cell: CellView, openOnly: boolean, closed: boolean): Slot[] {
  const post = { date: cell.date, shift: cell.shift, role: cell.role };
  const open = (skill: CellView['skill'], count: number, tag: string) =>
    Array.from({ length: count }, (_, i) => ({
      key: `${cell.role}-${tag}-${i}`,
      post: { ...post, skill },
      holder: null,
    }));
  const skillOf = (a: Assignment) => (closed ? a.skill : cell.skilled.includes(a.id) ? cell.skill : null);
  const people = [...cell.assigned]
    .sort((a, b) => Number(skillOf(b) !== null) - Number(skillOf(a) !== null))
    .map((a) => ({ key: String(a.id), post: { ...post, skill: skillOf(a) }, holder: a }));
  return [
    ...(openOnly ? [] : people),
    ...open(cell.skill, cell.openSkilled, 'skilled'),
    ...open(null, cell.openGeneral, 'open'),
  ];
}

interface PositionProps {
  post: Post;
  holder: Assignment | null;
  name: string | null;
  /** Set when the last change put this person here: their place in the order the change lands. */
  landing: number | undefined;
  /** Nobody else could take this post without asking. */
  thin: boolean;
  /** The preview waiting for Apply would take this person off. */
  leaving: boolean;
  /** An open slot the preview waiting for Apply would fill with `name`. */
  proposed: boolean;
  onClick: () => void;
}

function Position({ post, holder, name, landing, thin, leaving, proposed, onClick }: PositionProps) {
  return (
    <button
      type="button"
      className={`position ${holder || proposed ? ROLE_COLOR[post.role] : 'empty'} ${proposed ? 'proposed' : ''} ${landing === undefined ? '' : 'changed'} ${thin ? 'thin' : ''} ${leaving ? 'leaving' : ''}`}
      style={landing === undefined ? undefined : { animationDelay: `${Math.min(landing, 40) * 18}ms` }}
      title={`${postLabel(post)} · ${name ?? 'Open'}${proposed ? ' · Proposed: not on the schedule until you apply' : ''}${thin ? ' · No backup' : ''}${leaving ? ' · Proposed off' : ''}`}
      onClick={onClick}
    >
      <strong>
        {name ?? (
          <>
            <Plus size={13} />
            Open
          </>
        )}
      </strong>
      <small>
        {proposed ? 'Proposed' : ROLE_LABEL[post.role]}
        {post.skill && <BadgeCheck size={13} aria-label={SKILL_LABEL[post.skill]} />}
      </small>
    </button>
  );
}
