import { X } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';

interface Props {
  eyebrow?: string;
  title: string;
  onClose: () => void;
  children: ReactNode;
}

/** A modal panel from the right on desktop and from the bottom on a phone. Escape and the backdrop close it. */
export function Drawer({ eyebrow, title, onClose, children }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => ref.current?.showModal(), []);

  return (
    <dialog
      ref={ref}
      className="drawer"
      aria-labelledby="drawer-title"
      onClose={onClose}
      onClick={(e) => e.target === e.currentTarget && ref.current?.close()}
    >
      <article>
        <button type="button" className="close" onClick={() => ref.current?.close()} aria-label="Close">
          <X size={18} />
        </button>
        {eyebrow && <div className="eyebrow">{eyebrow}</div>}
        <h2 id="drawer-title">{title}</h2>
        {children}
      </article>
    </dialog>
  );
}
