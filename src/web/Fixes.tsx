import { ChevronRight } from 'lucide-react';
import type { FixView } from '../domain/api';

/**
 * Ways to close a gap, fewest people first. Each row drafts its command; nothing runs on click.
 * Without `onDraft` they're listed only, as in a preview that isn't on the schedule yet.
 */
export function Fixes({ fixes, onDraft }: { fixes: FixView[]; onDraft?: (text: string) => void }) {
  return (
    <ol className="fixes">
      {fixes.map((f) => {
        // "Ask Nina Shah: usually off Sunday days, 0/24h" reads as who, then what it stretches.
        const split = f.text.indexOf(': ');
        const [who, stretch] = split > 0 ? [f.text.slice(0, split), f.text.slice(split + 2)] : [f.text, ''];
        // Hours used against the limit ("0/24h", "40 → 48h") only back up the reason, as "overtime".
        const what = stretch
          .split(', ')
          .filter((p) => !/^\d+(\/| → )\d+h$/.test(p))
          .join(', ');
        // Only a move changes someone's booked shift, so only its cost is worth reading.
        const body = (
          <div>
            <b>{who}</b>
            {what && <span>{what}</span>}
            {f.kind === 'move' && <small>{f.cost}</small>}
          </div>
        );
        const { message } = f;
        return (
          <li key={f.text}>
            {onDraft && message !== null ? (
              <button type="button" aria-label={f.label} title={message} onClick={() => onDraft(message)}>
                {body}
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            ) : (
              body
            )}
          </li>
        );
      })}
    </ol>
  );
}
