// F81 look: every colour, space, corner and type step comes from the token
// file (components/ui/tokens.ts); no colour is written here.

export const SELECT_CSS = `
.fs81-selection { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; max-width: 100%; }
.fs81-textbar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); max-width: 100%; min-width: 0; padding: var(--fs-space-xs) var(--fs-space-sm); background-color: var(--fs-panel-raised); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); }
.fs81-textbar-label { font-size: var(--fs-text-label); color: var(--fs-ink-muted); margin-right: var(--fs-space-xs); white-space: nowrap; }
.fs81-group { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 2px; min-width: 0; padding-right: var(--fs-space-xs); border-right: 1px solid var(--fs-line); }
.fs81-group:last-child { border-right: 0; padding-right: 0; }
.fs81-btn { display: inline-flex; align-items: center; justify-content: center; min-width: 28px; min-height: 28px; padding: 0 var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); color: var(--fs-ink); font-size: var(--fs-text-label); max-width: 100%; }
.fs81-btn:hover { border-color: var(--fs-accent); }
.fs81-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.fs81-btn[aria-pressed="true"] { background-color: var(--fs-accent); border-color: var(--fs-accent); color: var(--fs-accent-ink); font-weight: 700; }
.fs81-swatch { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 2px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); }
.fs81-swatch[aria-pressed="true"] { border-color: var(--fs-accent); outline: 2px solid var(--fs-accent); }
.fs81-swatch-dot { display: block; width: 100%; height: 100%; border: 1px solid var(--fs-line); border-radius: 4px; }
.fs81-link { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); min-width: 0; max-width: 100%; }
.fs81-link-input { min-height: 28px; min-width: 0; width: 160px; max-width: 100%; padding: 0 var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); color: var(--fs-ink); font-size: var(--fs-text-label); }
.fs81-note { font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs81-notice { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); min-width: 0; max-width: 100%; padding: var(--fs-space-xs) var(--fs-space-sm); border: 1px solid var(--fs-amber); border-radius: var(--fs-radius-small); background-color: var(--fs-amber-soft); color: var(--fs-ink); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
.fs81-notice-reason { font-weight: 600; }
.fs81-notice-current { color: var(--fs-ink); }
.fs81-notice-x { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; margin-left: auto; border-radius: var(--fs-radius-small); color: var(--fs-ink-muted); flex: none; }
.fs81-notice-x:hover { color: var(--fs-ink); background-color: var(--fs-panel); }
.fs81-sending { font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs81-pt { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); min-width: 0; max-width: 100%; }
.fs81-pt-btn { display: inline-flex; align-items: center; min-height: 28px; padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-pill); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); }
.fs81-pt-btn:hover { border-color: var(--fs-accent); }
.fs81-pt-btn[aria-pressed="true"] { background-color: var(--fs-accent); border-color: var(--fs-accent); color: var(--fs-accent-ink); font-weight: 700; }
.fs81-pt-hint { font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs81-pt-chip { display: inline-flex; align-items: center; gap: var(--fs-space-xs); min-width: 0; max-width: 100%; padding: 2px var(--fs-space-xs) 2px var(--fs-space-sm); border: 1px solid var(--fs-accent); border-radius: var(--fs-radius-pill); background-color: var(--fs-accent-soft); color: var(--fs-ink); font-size: var(--fs-text-label); }
.fs81-pt-chip-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; max-width: 100%; }
.fs81-pt-chip-x { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; border-radius: var(--fs-radius-pill); color: var(--fs-ink-muted); flex: none; }
.fs81-pt-chip-x:hover { color: var(--fs-ink); background-color: var(--fs-accent-soft-strong); }
@media (max-width: 767px) {
  .fs81-selection { gap: 4px; }
  .fs81-textbar { padding: var(--fs-space-xs); gap: 4px; }
  .fs81-group { border-right: 0; padding-right: 0; }
  .fs81-link { width: 100%; }
  .fs81-link-input { flex: 1 1 120px; width: auto; }
  .fs81-pt-chip-text { white-space: normal; overflow-wrap: anywhere; }
}
`;
