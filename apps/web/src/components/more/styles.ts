// F91 — the styles for the six remaining menu screens and the setup checklist.
// Every colour and size comes from the token variables of F65's tokens file;
// no colour is written here.

export const MORE_CSS = `
.fs-more { display: flex; flex-direction: column; gap: var(--fs-space-md); min-width: 0; width: 100%; overflow-wrap: anywhere; }
.fs-more-head { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-more-title { margin: 0; font-size: var(--fs-text-title); font-weight: 700; color: var(--fs-ink); }
.fs-more-sub { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-more-h2 { margin: 0; font-size: var(--fs-text-body); font-weight: 700; color: var(--fs-ink); }
.fs-more-section { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; }
.fs-more-list { display: flex; flex-direction: column; gap: var(--fs-space-sm); margin: 0; padding: 0; list-style: none; min-width: 0; }
.fs-more-row { display: flex; flex-direction: column; gap: var(--fs-space-xs); padding: var(--fs-space-sm) var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); min-width: 0; }
.fs-more-row-head { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; }
.fs-more-name { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); min-width: 0; overflow-wrap: anywhere; }
.fs-more-line { margin: 0; font-size: var(--fs-text-body); color: var(--fs-ink); overflow-wrap: anywhere; white-space: pre-wrap; }
.fs-more-note { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-more-meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs) var(--fs-space-sm); margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-more-numbers { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: var(--fs-space-xs) var(--fs-space-sm); margin: 0; min-width: 0; }
.fs-more-number { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.fs-more-number-label { font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-more-number-value { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-more-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-sm); min-width: 0; }
.fs-more-link { color: var(--fs-accent); text-decoration: underline; }
.fs-more-alert { margin: 0; color: var(--fs-danger); font-size: var(--fs-text-body); }
.fs-more-notice { margin: 0; color: var(--fs-ink-muted); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
.fs-settings-section { display: flex; flex-direction: column; gap: var(--fs-space-sm); padding: var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); min-width: 0; }
.fs-settings-choice { display: flex; flex-wrap: wrap; gap: var(--fs-space-sm); margin: 0; padding: 0; border: 0; min-width: 0; }
.fs-settings-choice legend { padding: 0; margin-bottom: var(--fs-space-xs); font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-settings-radio { display: inline-flex; align-items: center; gap: var(--fs-space-xs); min-height: var(--fs-row); padding: var(--fs-space-xs) var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-pill); }
.fs-settings-radio-on { border-color: var(--fs-accent); background-color: var(--fs-accent-soft); }
.fs-settings-list { display: flex; flex-direction: column; gap: var(--fs-space-xs); margin: 0; padding: 0; list-style: none; min-width: 0; }
.fs-settings-item { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; padding: var(--fs-space-xs) 0; }
.fs-settings-item-text { min-width: 0; overflow-wrap: anywhere; font-size: var(--fs-text-body); color: var(--fs-ink); }
.fs-setup-summary { margin: 0 0 var(--fs-space-sm); font-size: var(--fs-text-body); color: var(--fs-ink); }
.fs-setup-steps { display: flex; flex-direction: column; gap: var(--fs-space-xs); margin: 0; padding: 0; list-style: none; min-width: 0; }
.fs-setup-step { display: flex; flex-direction: column; gap: var(--fs-space-xs); padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); min-width: 0; }
.fs-setup-step-head { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; }
.fs-setup-step-title { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-setup-step-number { color: var(--fs-ink-muted); font-variant-numeric: tabular-nums; }
.fs-setup-pill { border: 0; cursor: pointer; }
@media (max-width: 767px) {
  .fs-more-row { padding: var(--fs-space-sm); }
  .fs-settings-section { padding: var(--fs-space-sm); }
  .fs-more-numbers { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
`;
