import { Building2, CalendarDays, MessageCircle, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  pendingProposal,
  type ChangeView,
  type ChatResponse,
  type MessageView,
  type ModeView,
  type ScheduleView,
} from '../domain/api';
import { addDays, weekStartOf } from '../domain/dates';
import type { IsoDate } from '../domain/model';
import { api, HttpError } from './api';
import { Chat } from './Chat';
import { Inspector, type Focus } from './Inspector';
import { Team } from './Team';
import { Week } from './Week';

/** The week a change touched, when none of it is on screen. */
function weekOf(change: ChangeView, shown: IsoDate): IsoDate | null {
  const { added, removed, absencesAdded, absencesRemoved } = change.diff;
  const dates = [...added, ...removed].map((a) => a.date);
  const starts = [...absencesAdded, ...absencesRemoved].map((a) => a.start);
  const touched = [...dates, ...starts].sort();
  if (touched.length === 0 || touched.some((d) => d >= shown && d <= addDays(shown, 6))) return null;
  return weekStartOf(touched[0] ?? shown);
}

export function App() {
  const [schedule, setSchedule] = useState<ScheduleView>();
  const [failed, setFailed] = useState(false);
  const [mode, setMode] = useState<ModeView | null>(null);
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [pending, setPending] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [lastChange, setLastChange] = useState<ChangeView | null>(null);
  const [focus, setFocus] = useState<Focus | 'team' | null>(null);
  /** Narrow screens show the week or the chat, not both. */
  const [chatOpen, setChatOpen] = useState(false);
  /** A change landed while a narrow screen was on the chat, so the Week tab shows a dot. */
  const [unseen, setUnseen] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const requested = useRef(0);

  async function load(week: IsoDate | null) {
    const id = ++requested.current;
    try {
      const view = await api.schedule(week);
      if (id === requested.current) setSchedule(view);
    } catch {
      note('Couldn’t refresh the schedule. Reload the page to see the latest.');
    }
  }

  function note(text: string) {
    setMessages((all) => [...all, localNote(text)]);
  }

  useEffect(() => {
    Promise.all([api.schedule(null), api.transcript()]).then(
      ([view, transcript]) => {
        setSchedule(view);
        setMode(transcript.mode);
        setMessages(transcript.messages);
      },
      () => setFailed(true),
    );
  }, []);

  if (!schedule) {
    return (
      <div className={failed ? 'loading failed' : 'loading'}>
        <Logo />
        <p>{failed ? 'Couldn’t load the schedule. Refresh to retry.' : 'Loading the schedule…'}</p>
      </div>
    );
  }

  /**
   * One turn: a message, or Apply on a preview, shown as `label` while it's on its way. `reread`
   * takes the server's transcript, for a turn that also changed an earlier message.
   */
  async function turn(
    label: string,
    request: (view: ScheduleView) => Promise<ChatResponse>,
    retry = '',
    reread = false,
  ) {
    if (!schedule || pending) return;
    setPending(label);
    setDraft('');
    let response: ChatResponse;
    try {
      response = await request(schedule);
    } catch (error) {
      setPending(null);
      setDraft(retry);
      const why =
        error instanceof HttpError
          ? `The server ran into an error (${error.status}), so nothing changed.`
          : 'Couldn’t reach the server.';
      note(retry ? `${why} Your message is back in the box.` : why);
      return;
    }
    const change = response.messages.findLast((m) => m.change)?.change ?? null;
    // A typed "cancel" sets aside a preview shown earlier, so its Apply has to go too.
    const cancelled = response.messages.some((m) => m.details.cancels !== undefined);
    if (!reread && !cancelled && response.head === (change?.id ?? schedule.head)) {
      setMessages((all) => [...all, ...response.messages]);
    } else {
      // Another tab changed the schedule first: show its turns too, so Undo's target makes sense here.
      // After Apply, the preview it applied now says so; the server marked it in the same write.
      const transcript = await api.transcript().catch(() => null);
      setMessages((all) => transcript?.messages ?? [...all, ...response.messages]);
    }
    setLastChange(change);
    if (change) setUnseen(true);
    await load((change && weekOf(change, schedule.week)) ?? schedule.week);
    setPending(null);
  }

  const send = (message: string) =>
    turn(message, (view) => api.chat({ message, head: view.head, week: view.week }), message);

  const apply = (proposal: number) =>
    turn('Apply', (view) => api.apply({ proposal, head: view.head, week: view.week }), '', true);

  const cancel = (proposal: number) => turn('Cancel', () => api.cancel({ proposal }), '', true);

  // The calendar sketches the preview waiting for Apply, only while it still fits the schedule shown.
  const waiting = pendingProposal(messages)?.proposal;
  const proposed = waiting && waiting.head === schedule.head ? waiting.diff : null;

  /** Opens the chat (closing any drawer) and puts the cursor in the composer, with `text` drafted if given. */
  function toComposer(text?: string) {
    // Commit first: a hidden chat or an open modal can't take focus.
    flushSync(() => {
      setFocus(null);
      setChatOpen(true);
      if (text !== undefined) setDraft(text);
    });
    composer.current?.focus();
  }

  return (
    <>
      <button type="button" className="skip" onClick={() => toComposer()}>
        Skip to chat
      </button>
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
          <div className="mobile" role="group" aria-label="View">
            <button
              type="button"
              aria-pressed={!chatOpen}
              onClick={() => {
                setChatOpen(false);
                setUnseen(false);
              }}
            >
              <CalendarDays size={16} /> Week
              {unseen && chatOpen && <i title="The schedule changed" />}
            </button>
            <button type="button" aria-pressed={chatOpen} onClick={() => setChatOpen(true)}>
              <MessageCircle size={16} /> Chat
            </button>
          </div>
        </nav>
      </header>
      <main className={chatOpen ? 'chat-open' : ''}>
        <Week
          schedule={schedule}
          lastChange={lastChange}
          proposed={proposed}
          onWeek={(week) => void load(week)}
          onInspect={setFocus}
          onDraft={toComposer}
        />
        <Chat
          schedule={schedule}
          mode={mode}
          messages={messages}
          pending={pending}
          draft={draft}
          composer={composer}
          onDraft={setDraft}
          onSuggest={toComposer}
          onSend={(text) => void send(text)}
          onApply={(id) => void apply(id)}
          onCancel={(id) => void cancel(id)}
          shown={chatOpen}
        />
      </main>
      {focus === 'team' && <Team schedule={schedule} onClose={() => setFocus(null)} />}
      {focus && focus !== 'team' && (
        <Inspector
          key={JSON.stringify(focus)}
          focus={focus}
          schedule={schedule}
          onClose={() => setFocus(null)}
          onDraft={toComposer}
        />
      )}
    </>
  );
}

/** A note shown only in this tab, for when the server couldn't be reached. */
function localNote(text: string): MessageView {
  return {
    id: -Date.now(),
    at: new Date().toISOString(),
    role: 'assistant',
    text,
    handledBy: null,
    change: null,
    details: {},
  };
}

function Logo() {
  return (
    <svg className="logo" viewBox="0 0 40 40" width="34" height="34" fill="none" aria-hidden="true">
      <rect width="40" height="40" rx="12" fill="#0f5f4b" />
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
