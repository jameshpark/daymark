import type { ScheduleView, StaffView } from '../domain/api';
import { formatRange, formatWeekdays } from '../domain/dates';
import {
  ABSENCE_LABEL,
  EMPLOYMENT_LABEL,
  ROLES,
  ROLE_LABEL,
  SHIFTS,
  SKILL_LABEL,
  type Absence,
  type Role,
  type Shift,
} from '../domain/model';
import { listOf } from '../domain/text';
import { Drawer } from './Drawer';
import { ROLE_COLOR } from './ui';

const SHIFT_PLURAL: Record<Shift, string> = { day: 'days', evening: 'evenings', night: 'nights' };

/** "Days and evenings, Mon – Sat; nights, every day" */
function availability(person: StaffView): string {
  const byDays = new Map<string, Shift[]>();
  for (const shift of SHIFTS) {
    const days = formatWeekdays(person.availability.filter((w) => w.shift === shift).map((w) => w.weekday));
    if (days) byDays.set(days, [...(byDays.get(days) ?? []), shift]);
  }
  const text = [...byDays]
    .map(([days, shifts]) => `${listOf(shifts.map((s) => SHIFT_PLURAL[s]))}, ${days}`)
    .join('; ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

interface Props {
  schedule: ScheduleView;
  onClose: () => void;
}

/** Everyone on the team, with this week's hours against their limit and what limits them. */
export function Team({ schedule, onClose }: Props) {
  const away = (id: string) => schedule.absences.filter((a) => a.staffId === id);
  return (
    <Drawer
      eyebrow={schedule.community.name}
      title={`Care team (${schedule.staff.length})`}
      onClose={onClose}
    >
      <p>
        One shift a day, at least 10 hours off between shifts, and each person’s weekly hours as their
        ordinary weekly limit; an agreement can exceed it. A night belongs to the day it starts, for leave and
        for the week’s hours.
      </p>
      {ROLES.map((role) => (
        <section key={role} className={ROLE_COLOR[role]}>
          <h3>{ROLE_LABEL[role]}</h3>
          {schedule.staff
            .filter((s) => s.roles[0] === role)
            .map((s) => (
              <Member key={s.id} person={s} role={role} away={away(s.id)} />
            ))}
        </section>
      ))}
    </Drawer>
  );
}

function Member({ person, role, away }: { person: StaffView; role: Role; away: Absence[] }) {
  const quals = [
    ...person.roles.slice(1).map((r) => `also ${ROLE_LABEL[r]}`),
    ...person.skills.map((s) => SKILL_LABEL[s]),
  ];
  return (
    <div className={`member ${ROLE_COLOR[role]}`}>
      <div className="member-head">
        <b>{person.name}</b>
        <span>
          {person.hours} / {person.maxHours}h
        </span>
      </div>
      <div className="bar">
        <i style={{ width: `${Math.min(100, (100 * person.hours) / person.maxHours)}%` }} />
      </div>
      <small>
        {[EMPLOYMENT_LABEL[person.employment], ...quals].join(' · ')}
        <br />
        {availability(person)}
        {away.map((a) => (
          <span key={a.id} className="away-note">
            <br />
            {ABSENCE_LABEL[a.kind]} {formatRange(a.start, a.end)}
          </span>
        ))}
      </small>
    </div>
  );
}
