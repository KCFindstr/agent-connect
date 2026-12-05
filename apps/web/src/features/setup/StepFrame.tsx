/** Heading and short explanation shared by every setup step. */
import type { ReactElement, ReactNode } from "react";

export interface StepFrameProps {
  heading: ReactNode;
  body?: ReactNode;
  children?: ReactNode;
}

export function StepFrame({ heading, body, children }: StepFrameProps): ReactElement {
  return (
    <section className="flex min-w-0 flex-col gap-4">
      <header className="flex min-w-0 flex-col gap-1.5">
        <h3 className="pcr-display text-[22px] leading-tight text-ink">{heading}</h3>
        {body ? <p className="max-w-[64ch] text-[14px] leading-relaxed text-ink-soft">{body}</p> : null}
      </header>
      {children}
    </section>
  );
}

export function StepNote({ children }: { children: ReactNode }): ReactElement {
  return (
    <p role="note" className="rounded-xl border-2 border-dashed border-amber bg-amber/10 px-3 py-2 text-[13px] leading-snug text-ink">
      {children}
    </p>
  );
}
