// F87 — layout styles for the Skills and Knowledge part. Layout and spacing
// only; every colour and size reads a token variable from F65's token file.
export const LIBRARY_CSS = `
.fs-library { display: flex; flex-direction: column; gap: var(--fs-space-md); min-width: 0; }
.fs-library-design-note { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-library-section { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; }
.fs-library-head { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; }
.fs-library-title { margin: 0; font-size: var(--fs-text-title); line-height: 1.25; overflow-wrap: anywhere; }
.fs-library-sub { margin: 0; font-size: var(--fs-text-body); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-library-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-library-row { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; background-color: var(--fs-panel); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); padding: var(--fs-space-sm) var(--fs-space-md); }
.fs-library-row-main { display: flex; flex-direction: column; gap: 2px; flex: 1 1 220px; min-width: 0; }
.fs-library-row-head { display: flex; align-items: center; gap: var(--fs-space-xs); flex-wrap: wrap; min-width: 0; }
.fs-library-row-name { margin: 0; font-size: var(--fs-text-body); font-weight: 600; overflow-wrap: anywhere; }
.fs-library-line { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-library-note { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-library-block { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; background-color: var(--fs-panel); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); padding: var(--fs-space-md); }
.fs-library-block-title { margin: 0; font-size: var(--fs-text-body); font-weight: 600; overflow-wrap: anywhere; }
.fs-library-facts { margin: 0; display: grid; grid-template-columns: minmax(120px, 180px) minmax(0, 1fr); gap: var(--fs-space-xs) var(--fs-space-sm); min-width: 0; }
.fs-library-fact-label { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-library-fact-value { margin: 0; font-size: var(--fs-text-body); overflow-wrap: anywhere; min-width: 0; }
.fs-library-chips { display: flex; flex-wrap: wrap; gap: var(--fs-space-xs); min-width: 0; }
.fs-library-file-row { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; background-color: var(--fs-panel); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); padding: var(--fs-space-xs) var(--fs-space-sm); min-height: var(--fs-row); }
.fs-library-file-main { display: flex; flex-direction: column; min-width: 0; flex: 1 1 180px; }
.fs-library-file-name { margin: 0; font-size: var(--fs-text-body); overflow-wrap: anywhere; }
.fs-library-file-meta { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-library-actions { display: flex; align-items: center; gap: var(--fs-space-xs); flex-wrap: wrap; min-width: 0; }
.fs-library-confirm { display: flex; align-items: center; gap: var(--fs-space-xs); flex-wrap: wrap; min-width: 0; padding: var(--fs-space-xs); border: 1px solid var(--fs-amber); border-radius: var(--fs-radius-small); background-color: var(--fs-amber-soft); }
.fs-library-confirm-text { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-library-input { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
.fs-library-alert { margin: 0; font-size: var(--fs-text-label); color: var(--fs-danger); overflow-wrap: anywhere; }
@media (max-width: 767px) {
  .fs-library-facts { grid-template-columns: minmax(0, 1fr); gap: 2px; }
  .fs-library-row { padding: var(--fs-space-sm); }
  .fs-library-block { padding: var(--fs-space-sm); }
}
`;
