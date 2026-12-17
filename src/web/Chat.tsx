import {
  ArrowRightLeft,
  Check,
  ArrowUp,
  ArrowUpRight,
  ListPlus,
  PencilLine,
  Sparkles,
  Undo2,
  UserRoundMinus,
  WandSparkles,
} from 'lucide-react';
import { useEffect, useRef, type RefObject } from 'react';
import { MAX_MESSAGE, type Details, type MessageView, type ModeView, type ScheduleView } from '../domain/api';
import { formatWeek, weekDates, weekStartOf } from '../domain/dates';
import { plural } from '../domain/text';
import { ChangeCard, type GapState } from './ChangeCard';
import { Fixes } from './Fixes';

type Gap = NonNullable<Details['gaps']>[number];

const STARTERS = [
  { icon: WandSparkles, text: 'Fill all open shifts' },
  { icon: ListPlus, text: 'Weekends need 3 CNAs on day shift and 1 RN on nights' },
  { icon: UserRoundMinus, text: 'Maria called out sick Saturday' },
  { icon: ArrowRightLeft, text: 'Swap Jordan and Priya on Tuesday' },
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
  onSend: (text: string) => void;
  /** Applies the change a preview reply shows. */
  onApply: (messageId: number) => void;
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
  const days = weekDates(schedule.week);
  const gapState = (g: Gap): GapState => {
    if (!days.includes(g.date)) return 'unknown';
    const cell = schedule.cells.find((c) => c.date === g.date && c.shift === g.shift && c.role === g.role);
    const open = cell ? cell.openSkilled + cell.openGeneral : 0;
    // A gap can close because someone took it or because the rule no longer asks for it.
    if (!cell || cell.assigned.length - cell.over + open === 0) return 'removed';
    return open > 0 ? 'open' : 'filled';
  };

  return (
    <aside>
      <div className="assistant-title">
        <span>
          <Sparkles size={17} />
        </span>
        <div>
          Schedule assistant
          {mode && <small className={mode.kind}>{mode.label}</small>}
        </div>
      </div>

      <div className="history" ref={history} aria-live="polite">
        {messages.length === 0 && !pending && (
          <div className="intro">
            <div className="welcome">
              <Landscape />
              <h2>
                Let’s plan
                <br />
                the week.
              </h2>
            </div>
            <p>
              {open ? (
                <>
                  You have <b>{plural(open, 'open shift')}</b> {when}. Tell me what changed and I’ll show what
                  I did and why.
                </>
              ) : (
                'Every shift is covered. Tell me about a call-out or a staffing change.'
              )}
            </p>
            <div className="eyebrow">Try one</div>
            {STARTERS.map(({ icon: Icon, text }) => (
              <button key={text} type="button" onClick={() => onSend(text)}>
                <Icon size={16} />
                {text}
                <ArrowUpRight size={15} />
              </button>
            ))}
          </div>
        )}
        {messages.map((m) =>
          m.role === 'user' ? (
            <div key={m.id} className="user">
              {m.text}
            </div>
          ) : (
            <Reply
              key={m.id}
              message={m}
              newest={m === messages.at(-1)}
              schedule={schedule}
              gapState={gapState}
              busy={!!pending}
              onSuggest={onSuggest}
              onApply={onApply}
            />
          ),
        )}
        {pending && (
          <>
            <div className="user">{pending}</div>
            <div className="reply working">
              <Sparkles size={16} />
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
          {messages.length > 0 && (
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
  schedule: ScheduleView;
  gapState: (gap: Gap) => GapState;
  /** A message is on its way, so Apply waits. */
  busy: boolean;
  onSuggest: (text: string) => void;
  onApply: (messageId: number) => void;
}

function Reply({ message, newest, schedule, gapState, busy, onSuggest, onApply }: ReplyProps) {
  const { text, change, details } = message;
  const { gaps = [], fixes = [], suggestion, choices, fallback, proposal } = details;
  const [gap] = gaps;
  // Fixes stay offered while the post they fill is open; any other draft only until the next message.
  const fixing = gap && gapState(gap) === 'open' ? fixes : [];
  const drafts = gap || !newest ? [] : (choices ?? (suggestion ? [suggestion] : []));
  return (
    <div>
      <div className="reply">
        <Sparkles size={16} />
        <div>
          <p>{text}</p>
          {fallback && <small>{fallback}</small>}
        </div>
      </div>
      {fixing.length > 0 && <Fixes fixes={fixing} onDraft={onSuggest} />}
      {(change || gaps.length > 0) && (
        <ChangeCard
          diff={change?.diff ?? null}
          gaps={gaps}
          staff={schedule.staff}
          today={schedule.today}
          gapState={gapState}
        />
      )}
      {proposal && (
        <ChangeCard
          diff={proposal.diff}
          gaps={[]}
          staff={schedule.staff}
          today={schedule.today}
          gapState={gapState}
          preview={
            proposal.applied !== null
              ? {
                  status: (
                    <>
                      <Check size={13} /> Applied
                    </>
                  ),
                  action: null,
                }
              : {
                  status:
                    proposal.head === schedule.head
                      ? 'Not applied yet'
                      : 'Not applied · the schedule has changed since',
                  action: (
                    <button
                      type="button"
                      className="apply"
                      disabled={busy}
                      onClick={() => onApply(message.id)}
                    >
                      {proposal.head === schedule.head ? 'Apply' : 'Check again'}
                    </button>
                  ),
                }
          }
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
              <PencilLine size={14} /> {d.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Landscape() {
  return (
    <svg className="landscape" aria-hidden="true" viewBox="0 0 180 90" fill="none">
      <circle cx="123" cy="50" r="30" fill="#ffcb75" />
      <path d="M32 90Q91 30 180 60V90" fill="#c4e0bd" />
      <path d="M0 90Q64 51 163 90" fill="#95c7ad" />
      <path d="M69 90Q122 79 180 40V90" fill="#5a9c88" />
      <path
        d="M90 30q5 -2 8 3q2 -6 7 -7M65 48q4 -1 6 2q1 -4 5 -5"
        stroke="#377768"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      <path d="M123 90q35 -20 57 -19V90" fill="#327969" />
    </svg>
  );
}
