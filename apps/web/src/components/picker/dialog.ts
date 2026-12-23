// F78 — dialog keyboard behaviour for the ad picker: focus stays inside the
// window while it is open, Escape closes it, and closing returns focus to the
// control that opened it. Kept as small functions so the rules can be tested
// without a browser.

export const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export type FocusTarget = { focus: () => void };

export function nextTrapIndex(currentIndex: number, itemCount: number, shift: boolean): number {
  if (itemCount <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= itemCount) return shift ? itemCount - 1 : 0;
  if (shift) return currentIndex === 0 ? itemCount - 1 : currentIndex - 1;
  return currentIndex === itemCount - 1 ? 0 : currentIndex + 1;
}

export type DialogKeyEvent = {
  key: string;
  shiftKey?: boolean;
  preventDefault?: () => void;
};

export type DialogKeyContext = {
  activeIndex: number;
  itemCount: number;
  focusItem: (index: number) => void;
  close: () => void;
};

export type DialogKeyResult = 'closed' | 'trapped' | 'none';

export function handleDialogKey(event: DialogKeyEvent, context: DialogKeyContext): DialogKeyResult {
  if (event.key === 'Escape') {
    event.preventDefault?.();
    context.close();
    return 'closed';
  }
  if (event.key === 'Tab') {
    event.preventDefault?.();
    const next = nextTrapIndex(context.activeIndex, context.itemCount, Boolean(event.shiftKey));
    if (next >= 0) context.focusItem(next);
    return 'trapped';
  }
  return 'none';
}

export function restoreFocus(target: FocusTarget | null | undefined): void {
  if (target && typeof target.focus === 'function') target.focus();
}

export type ReturnFocusTarget = FocusTarget | { current: FocusTarget | null } | null | undefined;

export function resolveOpener(returnFocusTo: ReturnFocusTarget, active: FocusTarget | null): FocusTarget | null {
  if (returnFocusTo && typeof returnFocusTo === 'object') {
    if ('current' in returnFocusTo) return returnFocusTo.current ?? active;
    if (typeof (returnFocusTo as FocusTarget).focus === 'function') return returnFocusTo as FocusTarget;
  }
  return active;
}
