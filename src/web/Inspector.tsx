import { useEffect, useState } from 'react';
import type { InspectView, ScheduleView } from '../domain/api';
import { formatDay } from '../domain/dates';
import { SHIFT_INFO, firstName, postLabel, type Assignment, type Post } from '../domain/model';
import { api } from './api';
import { Drawer } from './Drawer';

export interface Focus {
  post: Post;
  holder: Assignment | null;
}

interface Props {
  focus: Focus;
  schedule: ScheduleView;
  onClose: () => void;
}

/** One position: why its holder got it, who else could take it, and what stops everyone else in the role. */
export function Inspector({ focus: { post, holder }, schedule, onClose }: Props) {
  const [view, setView] = useState<InspectView | 'failed'>();
  const person = holder && schedule.staff.find((s) => s.id === holder.staffId);

  useEffect(() => {
    if (schedule.closed) return;
    let current = true;
    api.inspect(post).then(
      (v) => current && setView(v),
      () => current && setView('failed'),
    );
    return () => {
      current = false;
    };
  }, [post, schedule.closed]);

  return (
    <Drawer
      eyebrow={`${formatDay(post.date)} · ${SHIFT_INFO[post.shift].label} · ${SHIFT_INFO[post.shift].hours}`}
      title={person?.name ?? 'Open position'}
      onClose={onClose}
    >
      <p>
        {postLabel(post)}
        {post.skill && ' required'}
      </p>
      {holder && person && (
        <p className="reason">
          <b>Why {firstName(person)}:</b> {holder.reason}
        </p>
      )}
      {schedule.closed ? (
        <p className="note">This week is closed. It shows what was worked.</p>
      ) : view === 'failed' ? (
        <p className="note">Couldn’t check the team. Close and try again.</p>
      ) : !view ? (
        <p className="note">Checking the team…</p>
      ) : (
        <>
          <h3>{holder ? 'Could cover instead' : 'Could cover'}</h3>
          {view.options.length === 0 ? (
            <p className="note">Nobody {holder ? 'else ' : ''}can take it without breaking a rule.</p>
          ) : (
            <ol className="options">
              {view.options.map((o) => (
                <li key={o.name}>
                  <b>{o.name}</b>
                  <span>{o.note}</span>
                </li>
              ))}
            </ol>
          )}
          {view.blocked.length > 0 && (
            <details open={view.options.length === 0}>
              <summary>Ruled out ({view.blocked.length})</summary>
              <ul className="blocked">
                {view.blocked.map((b) => (
                  <li key={b.name}>{b.why}</li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </Drawer>
  );
}
