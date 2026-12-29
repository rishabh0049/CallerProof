import type { ReactNode } from 'react';

/** A wide table scrolls in its own box, which must be reachable by keyboard. */
export function Scroll({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region needs focus
    <section className="card scroll" aria-label={label} tabIndex={0}>
      {children}
    </section>
  );
}
