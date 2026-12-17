import {
  ArrowRightLeft,
  ArrowUp,
  CalendarCheck,
  Check,
  ListPlus,
  Undo2,
  UserRoundMinus,
  X,
} from 'lucide-react';
import { useEffect, useRef, type RefObject } from 'react';
import {
  MAX_MESSAGE,
  pendingProposal,
  type Details,
  type MessageView,
  type ModeView,
  type ScheduleView,
} from '../domain/api';
import { formatWeek, weekStartOf } from '../domain/dates';
import { draftOutOfDate, outOfDate } from '../domain/tell';
import { plural } from '../domain/text';
import { ChangeCard, Tell, type GapState } from './ChangeCard';
import { Fixes } from './Fixes';
import { gapState as gapNow } from './ui';

type Gap = NonNullable<Details['gaps']>[number];

/** What every pick is checked against, hard rules first. */
const RULES = [
  'Role',
  'Certification',
  'Time off',
  'One shift a day',
  '10h rest',
  'Usual days',
  'Weekly hours',
];

const STARTERS = [
  { icon: CalendarCheck, text: 'Fill all open shifts' },
  { icon: ListPlus, text: 'Weekends need 3 CNAs on day shift and 1 RN on nights' },
  { icon: UserRoundMinus, text: 'Maria called out sick Saturday' },
  { icon: ArrowRightLeft, text: 'Swap Ava and Jordan on Friday' },
];

interface Props {
  schedule: ScheduleView;
  mode: ModeView | null;
  messages: MessageView[];
  pending: string | null;
  draft: string;
  composer: RefObject<HTMLTextAreaElement | null>;
  onDraft: (text: string) => void;
  /** Puts a suggested command in the composer for the manager to check and send. */
  onSuggest: (text: string) => void;
  /** `drafted` marks an example the app wrote, sent as is. */
  onSend: (text: string, drafted?: boolean) => void;
  /** Applies the change a preview reply shows. */
  onApply: (messageId: number) => void;
  /** Sets a preview aside without writing anything. */
  onCancel: (messageId: number) => void;
  /** Flips when a narrow screen switches to the chat, which was hidden while it updated. */
  shown: boolean;
}

export function Chat({
  schedule,
  mode,
  messages,
  pending,
  draft,
  composer,
  onDraft,
  onSuggest,
  onSend,
  onApply,
  onCancel,
  shown,
}: Props) {
  const history = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = history.current;
    if (!box) return;
    // Open on the newest exchange: its reply and gaps come before a long list of rows.
    const last = [...box.querySelectorAll('.user')].at(-1);
    const top = last
      ? last.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 12
      : 0;
    box.scrollTo({ top: last ? top : box.scrollHeight });
  }, [messages, pending, shown]);

  const open = schedule.cells.reduce((n, c) => n + c.openSkilled + c.openGeneral, 0);
  const when =
    schedule.week === weekStartOf(schedule.today) ? 'this week' : `for ${formatWeek(schedule.week)}`;
  // A change retires the drafts and fixes offered before it: they answered a schedule that's gone.
  const latestChange = messages.findLastIndex((m) => m.change);
  const stale = outOfDate(messages.flatMap((m) => (m.change ? [m.change] : [])));
  const live = pendingProposal(messages)?.id;
  // The header names who reads messages; a reply says so only when that reader was down.
  const handler = (m: MessageView) =>
    m.handledBy === 'fallback' ? (m.details.fallback ?? 'Local interpreter') : null;

  return (
    <aside>
      <div className="assistant-title">
        <h2>Assistant</h2>
        {mode && (
          <small className={mode.kind} title={mode.label}>
            {mode.label.split(' · ')[0]}
          </small>
        )}
      </div>

      <div className="history" ref={history} aria-live="polite">
        {messages.length === 0 && !pending && (
          <div className="intro">
            <h2>What changed?</h2>
            <p>
              {open ? (
                <>
                  <b>{plural(open, 'open shift')}</b> {when}.{' '}
                </>
              ) : (
                'Every shift is covered. '
              )}
              Tell me about a call-out, a new need or someone’s yes. You’ll see the exact change and why
              before anything is saved.
            </p>
            <div className="starters">
              {STARTERS.map(({ icon: Icon, text }) => (
                <button key={text} type="button" onClick={() => onSend(text, true)}>
                  <Icon size={16} />
                  {text}
                </button>
              ))}
            </div>
            <div className="rules">
              <span>Every pick is checked against</span>
              <ul>
                {RULES.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </div>
          </div>
        )}
        {messages.map((m, i) =>
          m.role === 'user' ? (
            // A pressed Apply or Cancel already shows under its preview; the row stays for screen readers.
            <div key={m.id} className={m.details.pressed ? 'user pressed' : 'user'}>
              {m.text}
            </div>
          ) : (
            <Reply
              key={m.id}
              message={m}
              newest={m === messages.at(-1)}
              retired={i < latestChange}
              live={m.id === live}
              outOfDate={!!m.change && stale.has(m.change.id)}
              draftStale={[m.details.outreach, m.details.request].some(
                (d) =>
                  d &&
                  draftOutOfDate(
                    d,
                    messages.slice(i + 1).flatMap((l) => (l.change ? [l.change] : [])),
                  ),
              )}
              handler={handler(m)}
              schedule={schedule}
              gapState={(g) => gapNow(schedule, messages, g, i)}
              busy={!!pending}
              onSuggest={onSuggest}
              onApply={onApply}
              onCancel={onCancel}
            />
          ),
        )}
        {pending && (
          <>
            <div className="user">{pending}</div>
            <div className="reply working">
              <p>
                Working on it…
                <span className="dots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              </p>
            </div>
          </>
        )}
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim() && !pending) onSend(draft.trim());
        }}
      >
        {schedule.undo && (
          <button
            type="button"
            className="undo"
            title={`Undo: ${schedule.undo.summary}`}
            disabled={!!pending}
            onClick={() => onSend('Undo')}
          >
            <Undo2 size={14} />
            <span>Undo: {schedule.undo.summary}</span>
          </button>
        )}
        <div className="compose">
          <textarea
            ref={composer}
            rows={2}
            maxLength={MAX_MESSAGE}
            aria-label="Message the schedule assistant"
            placeholder="Tell me what changed…"
            value={draft}
            onChange={(e) => onDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <button type="submit" disabled={!!pending || !draft.trim()} aria-label="Send">
            <ArrowUp size={20} />
          </button>
        </div>
        <div className="hint">
          One change per message · Enter to send
          {(messages.length > 0 || pending) && (
            <details
              className="examples"
              onKeyDown={(e) => e.key === 'Escape' && e.currentTarget.removeAttribute('open')}
            >
              <summary>Examples</summary>
              <div>
                {STARTERS.map(({ icon: Icon, text }) => (
                  <button
                    key={text}
                    type="button"
                    onClick={(e) => {
                      e.currentTarget.closest('details')?.removeAttribute('open');
                      onSuggest(text);
                    }}
                  >
                    <Icon size={14} />
                    {text}
                  </button>
                ))}
              </div>
            </details>
          )}
        </div>
      </form>
    </aside>
  );
}

interface ReplyProps {
  message: MessageView;
  /** The last message in the chat, so its drafts still answer the latest state. */
  newest: boolean;
  /** A later change superseded what this reply offered. */
  retired: boolean;
  /** The preview still waiting for the manager. */
  live: boolean;
  /** A later Undo took back this reply's change. */
  outOfDate: boolean;
  /** A later change answered or overtook the ask or request this reply drafted. */
  draftStale: boolean;
  /** Which reader answered: the local interpreter, a model, or the fallback and why. */
  handler: string | null;
  schedule: ScheduleView;
  gapState: (gap: Gap) => GapState;
  /** A message is on its way, so Apply waits. */
  busy: boolean;
  onSuggest: (text: string) => void;
  onApply: (messageId: number) => void;
  onCancel: (messageId: number) => void;
}

function Reply(props: ReplyProps) {
  const {
    message,
    newest,
    retired,
    live,
    outOfDate: stale,
    draftStale,
    handler,
    schedule,
    gapState,
    onSuggest,
  } = props;
  const { text, change, details } = message;
  const { gaps = [], fixes = [], suggestion, choices, proposal, notes, outreach, request } = details;
  const [gap] = gaps;
  // Fixes stay offered while the post they fill is open and nothing has changed since; a preview
  // only lists them, as they're drafted against the schedule once it's applied. Any other draft
  // lasts until the next message.
  const fixing = !proposal && !retired && gap && gapState(gap) === 'open' ? fixes : [];
  const drafts = gap || !newest ? [] : (choices ?? (suggestion ? [suggestion] : []));
  return (
    <div>
      <div className="reply">
        <p>{text}</p>
        {handler && <small>{handler}</small>}
      </div>
      {proposal && <Decision {...props} proposal={proposal} />}
      {outreach && (
        <div className="card">
          <Tell
            title={`Ask ${outreach.to}`}
            lines={[outreach.text]}
            text={outreach.text}
            blocked={draftStale ? 'Out of date' : null}
            quote
          />
        </div>
      )}
      {request && (
        <div className="card">
          <Tell
            title="Outside-cover request"
            lines={[request.text]}
            text={request.text}
            blocked={draftStale ? 'Out of date' : null}
            quote
          />
        </div>
      )}
      {proposal && live && (
        <ChangeCard
          diff={proposal.diff}
          gaps={gaps}
          staff={schedule.staff}
          today={schedule.today}
          gapState={() => 'projected'}
          notes={notes}
          ways={fixes.length > 0 && <Fixes fixes={fixes} />}
          week={schedule.week}
          preview
        />
      )}
      {!proposal && (change || gaps.length > 0) && (
        <ChangeCard
          diff={change?.diff ?? null}
          gaps={gaps}
          staff={schedule.staff}
          today={schedule.today}
          gapState={gapState}
          ways={fixing.length > 0 && <Fixes fixes={fixing} onDraft={onSuggest} />}
          week={change ? schedule.week : undefined}
          outOfDate={stale}
        />
      )}
      {drafts.length > 0 && (
        <div className="drafts">
          {drafts.map((d) => (
            <button
              key={d.message}
              type="button"
              className={drafts.length > 1 ? 'choice' : 'suggestion'}
              title={d.message}
              onClick={() => onSuggest(d.message)}
            >
              {d.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Apply and Cancel on the preview still waiting, right under its headline; what became of any other. */
function Decision({
  message,
  live,
  schedule,
  busy,
  onApply,
  onCancel,
  proposal,
}: ReplyProps & { proposal: NonNullable<Details['proposal']> }) {
  if (proposal.applied !== null) {
    return (
      <div className="decision done">
        <Check size={14} /> Applied
      </div>
    );
  }
  if (proposal.cancelled) return <div className="decision done">Cancelled · nothing changed</div>;
  if (!live) return <div className="decision done">Replaced by a newer preview · not applied</div>;
  const current = proposal.head === schedule.head;
  return (
    <div className="decision">
      {!current && <span>The schedule changed since this preview.</span>}
      <button type="button" className="apply" disabled={busy} onClick={() => onApply(message.id)}>
        {current ? (
          <>
            <Check size={15} /> Apply
          </>
        ) : (
          'Plan again'
        )}
      </button>
      <button type="button" className="dismiss" disabled={busy} onClick={() => onCancel(message.id)}>
        <X size={15} /> Cancel
      </button>
      {current && <small>Nothing changes until you apply.</small>}
    </div>
  );
}
