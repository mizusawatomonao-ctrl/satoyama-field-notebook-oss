import type { ReactNode } from "react";
import Link from "next/link";

/** Small mobile-first primitives. Tap targets ≥ 44px, large text, no client JS. */

export const inputClass =
  "w-full rounded-md border border-current/30 bg-transparent px-3 py-3 text-base";
export const buttonClass =
  "inline-flex min-h-11 items-center justify-center rounded-md bg-accent px-4 py-3 text-base font-medium text-white disabled:opacity-60";
export const secondaryButtonClass =
  "inline-flex min-h-11 items-center justify-center rounded-md border border-current/30 px-4 py-3 text-base";

export function Page({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col gap-5 p-4 pb-24">{children}</main>
  );
}

export function PageHeader({
  title,
  back,
  eyebrow,
  action,
}: {
  title: string;
  back?: { href: string; label: string };
  eyebrow?: string;
  action?: ReactNode;
}) {
  return (
    <header className="flex flex-col gap-1">
      {back ? (
        <Link href={back.href} className="text-sm text-accent">
          ← {back.label}
        </Link>
      ) : null}
      {eyebrow ? <p className="text-xs uppercase tracking-wide opacity-60">{eyebrow}</p> : null}
      <div className="flex items-start justify-between gap-3">
        <h1 className="text-xl font-semibold">{title}</h1>
        {action}
      </div>
    </header>
  );
}

export function Card({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-current/15 p-4">
      {title ? <h2 className="mb-2 text-sm font-medium opacity-70">{title}</h2> : null}
      {children}
    </section>
  );
}

export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
}) {
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span>{label}</span>
      {children}
      {hint ? <span className="text-xs opacity-60">{hint}</span> : null}
    </label>
  );
}

export function FormError({ message }: { message?: string }) {
  if (!message) return null;
  return (
    <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-800">
      {message}
    </p>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <p className="text-sm opacity-70">{children}</p>;
}
