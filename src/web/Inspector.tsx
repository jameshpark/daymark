import { MessageSquarePlus } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { InspectView, ScheduleView } from '../domain/api';
import { formatDay } from '../domain/dates';
import { SHIFT_INFO, firstName, postLabel, type Assignment, type Post } from '../domain/model';
import { api } from './api';
import { Drawer } from './Drawer';
import { Fixes } from './Fixes';

export interface Focus {
  post: Post;
  holder: Assignment | null;
  /** Who the waiting preview would put on this open post, and why. */
  proposed?: Assignment;
}

interface Props {
  focus: Focus;
  schedule: ScheduleView;
  onClose: () => void;
  /** Puts a command in the chat box. The inspector never changes the schedule itself. */
  onDraft: (text: string) => void;
}

/** One position: why its holder got it, who else could take it, and what stops everyone else in the role. */
export function Inspector({ focus: { post, holder, proposed }, schedule, onClose, onDraft }: Props) {
  const [view, setView] = useState<InspectView | 'failed'>();
  const person = holder && schedule.staff.find((s) => s.id === holder.staffId);
  const pick = proposed && schedule.staff.find((s) => s.id === proposed.staffId);
  // A shift already worked, earlier today or before, is the record: nobody is drafted onto it.
  const past =
    post.date < schedule.today ||
    schedule.cells.some((c) => c.date === post.date && c.shift === post.shift && c.settled);

  useEffect(() => {
    if (past) return;
    let current = true;
    api.inspect(holder ? { assignment: holder.id } : post).then(
      (v) => current && setView(v),
      () => current && setView('failed'),
    );
    return () => {
      current = false;
    };
  }, [post, holder, past]);

  return (
    <Drawer
      eyebrow={`${formatDay(post.date)} · ${SHIFT_INFO[post.shift].label} · ${SHIFT_INFO[post.shift].hours}`}
      title={person?.name ?? pick?.name ?? 'Open position'}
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
      {proposed && pick && (
        <>
          <p className="note">Proposed: not on the schedule until you apply.</p>
          <p className="reason">
            <b>Why {firstName(pick)}:</b> {proposed.reason}
          </p>
        </>
      )}
      {past ? (
        <p className="note">This shift is over. It shows what was worked.</p>
      ) : view === 'failed' ? (
        <p className="note">Couldn’t check the team. Close and try again.</p>
      ) : !view ? (
        <p className="note">Checking the team…</p>
      ) : !view.needed && person ? (
        <p className="note">
          {firstName(person)} is over the rule here, so nobody needs to cover if they leave.
        </p>
      ) : (
        <>
          {person && view.post.skill !== post.skill && (
            <p className="note">
              If {firstName(person)} leaves, this opens a {postLabel(view.post)} post: someone else on the
              shift holds the certification.
            </p>
          )}
          <h3>{person ? `If ${firstName(person)} can’t make it` : 'Could cover'}</h3>
          {view.options.length === 0 ? (
            <p className="note">
              {view.fixes.length > 0 && view.fixes.every((f) => f.kind === 'outside')
                ? 'Nobody on the roster can take it.'
                : view.fixes.length > 0
                  ? `No direct cover: nobody ${holder ? 'else ' : ''}could take this without asking.`
                  : `Nobody ${holder ? 'else ' : ''}can take it without breaking a rule.`}
            </p>
          ) : (
            <ol className="options">
              {view.options.map((o) => (
                <li key={o.name}>
                  <div>
                    <b>{o.name}</b>
                    <span>{o.note}</span>
                  </div>
                  <button type="button" onClick={() => onDraft(o.message)}>
                    <MessageSquarePlus size={14} />
                    {person ? 'Give to' : 'Assign'} {o.name.split(' ')[0]}
                  </button>
                </li>
              ))}
            </ol>
          )}
          {view.noFix && <p className="note">{view.noFix}</p>}
          {view.fixes.length > 0 && (
            <>
              <h3>{person ? 'Ways to cover it' : 'Ways to close it'}</h3>
              <Fixes fixes={view.fixes} onDraft={onDraft} />
            </>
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
