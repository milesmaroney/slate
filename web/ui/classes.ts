import { createElement, type ReactNode } from 'react';

// text-base below md: iOS Safari zooms the page when a focused field's font is smaller than 16px.
export const inputClass =
  'w-full rounded-lg border border-line bg-wash/5 px-3 py-2 text-base text-fg outline-none md:text-sm placeholder:text-faint focus:border-violet/70 focus:ring-2 focus:ring-violet/30';
export const buttonClass =
  'rounded-lg bg-linear-to-br from-violet to-cyan px-3.5 py-2 text-sm font-semibold text-white shadow-[0_8px_24px_rgb(139_123_255/0.35)] transition hover:brightness-110 disabled:opacity-50';
export const ghostButtonClass = 'rounded-lg border border-line px-3 py-2 text-sm text-muted transition hover:bg-wash/5 hover:text-fg';

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return createElement('label', { className: 'mb-3 block text-xs font-medium text-muted' }, createElement('span', { className: 'mb-1.5 block' }, label), children);
}
