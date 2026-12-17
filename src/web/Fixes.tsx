import { PencilLine } from 'lucide-react';
import type { FixView } from '../domain/api';

/**
 * Ways to close a gap, fewest people first, each with who has to agree and what
 * already-booked shifts it changes. A button drafts the command; nothing runs on click.
 * Without `onDraft` they're listed only, as in a preview that isn't on the schedule yet.
 */
export function Fixes({ fixes, onDraft }: { fixes: FixView[]; onDraft?: (text: string) => void }) {
  return (
    <ol className="fixes">
      {fixes.map((f, i) => (
        <li key={f.text}>
          <div>
            {f.text}
            <small>{f.cost}</small>
          </div>
          {onDraft && f.message !== null && (
            <button
              type="button"
              className={i === 0 ? 'suggestion' : 'choice'}
              title={f.message}
              onClick={() => onDraft(f.message ?? '')}
            >
              <PencilLine size={14} /> {f.label}
            </button>
          )}
        </li>
      ))}
    </ol>
  );
}
