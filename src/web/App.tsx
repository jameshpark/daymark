import { Building2, Users } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ScheduleView } from '../domain/api';
import type { IsoDate } from '../domain/model';
import { api } from './api';
import { Inspector, type Focus } from './Inspector';
import { Team } from './Team';
import { Week } from './Week';

export function App() {
  const [week, setWeek] = useState<IsoDate | null>(null);
  const [schedule, setSchedule] = useState<ScheduleView>();
  const [failed, setFailed] = useState(false);
  const [focus, setFocus] = useState<Focus | 'team' | null>(null);

  useEffect(() => {
    let current = true;
    api.schedule(week).then(
      (view) => current && setSchedule(view),
      () => current && setFailed(true),
    );
    return () => {
      current = false;
    };
  }, [week]);

  if (!schedule) {
    return (
      <p className="loading">
        {failed ? 'Couldn’t load the schedule. Refresh to retry.' : 'Loading the schedule…'}
      </p>
    );
  }

  return (
    <>
      <header>
        <nav>
          <div className="brand">
            <Logo />
            Daymark
          </div>
          <div className="location">
            <Building2 size={17} />
            {schedule.community.name}
            <span>· {schedule.community.tagline}</span>
          </div>
          <button type="button" className="team-button" onClick={() => setFocus('team')}>
            <Users size={17} /> Team <b>{schedule.staff.length}</b>
          </button>
        </nav>
      </header>
      <main>
        <Week schedule={schedule} onWeek={setWeek} onInspect={setFocus} />
      </main>
      {focus === 'team' && <Team schedule={schedule} onClose={() => setFocus(null)} />}
      {focus && focus !== 'team' && (
        <Inspector
          key={JSON.stringify(focus)}
          focus={focus}
          schedule={schedule}
          onClose={() => setFocus(null)}
        />
      )}
    </>
  );
}

function Logo() {
  return (
    <svg viewBox="0 0 40 40" width="35" height="35" fill="none" aria-hidden="true">
      <rect width="40" height="40" rx="12" fill="#10644f" />
      <path d="M10 25a10 10 0 0 1 20 0" fill="#ffd180" />
      <path
        d="M8 28h24M14 32h12M20 7v4M9 12l3 3M31 12l-3 3"
        stroke="#fff9dd"
        strokeWidth="2.4"
        strokeLinecap="round"
      />
    </svg>
  );
}
