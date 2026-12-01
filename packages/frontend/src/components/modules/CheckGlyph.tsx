/**
 * CheckGlyph — the open ring / filled check used by list widgets (to-do,
 * chores). Sized in em so it follows the row's type.
 */

import './CheckGlyph.css';

export function CheckGlyph({ done }: { done: boolean }) {
  return (
    <svg className="check-glyph" viewBox="0 0 16 16" aria-hidden="true">
      {done ? (
        <>
          <circle cx="8" cy="8" r="7" className="check-glyph-fill" />
          <path d="M4.8 8.3l2.2 2.2 4.3-4.6" className="check-glyph-check" />
        </>
      ) : (
        <circle cx="8" cy="8" r="6.4" className="check-glyph-ring" />
      )}
    </svg>
  );
}
