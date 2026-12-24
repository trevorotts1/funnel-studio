// F83's styles: top-bar page chooser, saved mark, undo/redo/history controls
// and the history panel. Every colour, space and radius comes from the token
// file (F65); this file writes no colour of its own.

export const HISTORY_CSS = `
.fs-history-controls { position: relative; display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); min-width: 0; }
.fs-history-btn { display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-height: var(--fs-row); padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); }
.fs-history-btn:hover:not([disabled]) { border-color: var(--fs-accent); }
.fs-history-btn[aria-pressed="true"] { border-color: var(--fs-accent); background-color: var(--fs-accent-soft); color: var(--fs-accent); }
.fs-history-btn[disabled] { opacity: 0.55; cursor: not-allowed; }
.fs-history-feedback { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: var(--fs-text-label); }
.fs-history-error { color: var(--fs-danger); overflow-wrap: anywhere; }
.fs-history-notice { color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-history-panel { position: fixed; top: 64px; right: var(--fs-space-md); z-index: 50; width: min(360px, calc(100vw - var(--fs-space-lg))); max-height: calc(100vh - 88px); overflow-y: auto; display: flex; flex-direction: column; gap: var(--fs-space-sm); padding: var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); background-color: var(--fs-panel); box-shadow: 0 12px 32px var(--fs-overlay); min-width: 0; }
.fs-history-panel-head { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); min-width: 0; }
.fs-history-panel-title { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); }
.fs-history-close { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink-muted); flex: none; }
.fs-history-close:hover { border-color: var(--fs-accent); color: var(--fs-ink); }
.fs-history-older { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; margin: 0; padding: var(--fs-space-xs) var(--fs-space-sm); border: 1px solid var(--fs-amber); border-radius: var(--fs-radius-small); background-color: var(--fs-amber-soft); color: var(--fs-amber-ink); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
.fs-history-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-history-item { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; padding: var(--fs-space-xs) 0; border-top: 1px solid var(--fs-line); }
.fs-history-item:first-child { border-top: 0; padding-top: 0; }
.fs-history-view { display: flex; flex-direction: column; gap: 2px; width: 100%; min-width: 0; min-height: var(--fs-row); padding: var(--fs-space-xs) var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); text-align: left; overflow-wrap: anywhere; }
.fs-history-view:hover { border-color: var(--fs-accent); }
.fs-history-view[aria-pressed="true"] { border-color: var(--fs-accent); background-color: var(--fs-accent-soft); }
.fs-history-rev { font-weight: 600; color: var(--fs-ink); }
.fs-history-desc { color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-history-meta { display: flex; flex-wrap: wrap; gap: var(--fs-space-xs); color: var(--fs-ink-muted); font-size: var(--fs-text-label); }
.fs-history-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); min-width: 0; }
.fs-history-restore { min-height: 30px; padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); }
.fs-history-restore:hover:not([disabled]) { border-color: var(--fs-accent); }
.fs-history-restore[disabled] { opacity: 0.55; cursor: not-allowed; }
.fs-history-confirm { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; padding: var(--fs-space-sm); border: 1px solid var(--fs-accent); border-radius: var(--fs-radius-small); background-color: var(--fs-accent-soft); font-size: var(--fs-text-label); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-history-confirm p { margin: 0; }
.fs-history-confirm-btn { min-height: 30px; padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-accent); border-radius: var(--fs-radius-small); background-color: var(--fs-accent); color: var(--fs-accent-ink); font-size: var(--fs-text-label); font-weight: 600; }
.fs-history-confirm-cancel { min-height: 30px; padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); color: var(--fs-ink); font-size: var(--fs-text-label); }
.fs-history-empty { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-older-version-mark { display: inline-flex; align-items: center; min-height: 24px; padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-amber); border-radius: var(--fs-radius-pill); background-color: var(--fs-amber-soft); color: var(--fs-amber-ink); font-size: var(--fs-text-label); font-weight: 600; overflow-wrap: anywhere; }
.fs-page-chooser { position: relative; display: inline-block; min-width: 0; }
.fs-page-chooser-btn { display: inline-flex; align-items: center; gap: var(--fs-space-xs); min-height: var(--fs-row); max-width: 100%; padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); min-width: 0; }
.fs-page-chooser-btn:hover { border-color: var(--fs-accent); }
.fs-page-chooser-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 180px; }
.fs-page-chooser-error { margin: var(--fs-space-xs) 0 0; font-size: var(--fs-text-label); color: var(--fs-danger); overflow-wrap: anywhere; }
.fs-page-chooser-menu { position: absolute; left: 0; top: calc(100% + 4px); z-index: 60; width: min(360px, calc(100vw - var(--fs-space-lg))); max-height: 70vh; overflow-y: auto; margin: 0; padding: var(--fs-space-xs); list-style: none; display: flex; flex-direction: column; gap: var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); background-color: var(--fs-panel); box-shadow: 0 12px 32px var(--fs-overlay); }
.fs-page-chooser-item { display: flex; flex-direction: column; gap: var(--fs-space-xs); width: 100%; min-width: 0; padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); text-align: left; overflow-wrap: anywhere; }
.fs-page-chooser-item:hover { border-color: var(--fs-accent); }
.fs-page-chooser-item[aria-selected="true"] { border-color: var(--fs-accent); background-color: var(--fs-accent-soft); }
.fs-version-top { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); min-width: 0; }
.fs-version-name { font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-version-tag { display: inline-flex; align-items: center; min-height: 20px; padding: 0 var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-pill); font-size: var(--fs-text-label); font-weight: 600; color: var(--fs-ink-muted); background-color: var(--fs-panel); white-space: nowrap; }
.fs-version-tag[data-tag="test"], .fs-version-tag[data-tag="waiting_for_yes"] { border-color: var(--fs-amber); color: var(--fs-amber-ink); background-color: var(--fs-amber-soft); }
.fs-version-live { display: inline-flex; align-items: center; min-height: 20px; padding: 0 var(--fs-space-xs); border: 1px solid var(--fs-green); border-radius: var(--fs-radius-pill); background-color: var(--fs-green-soft); color: var(--fs-green); font-size: var(--fs-text-label); font-weight: 600; white-space: nowrap; }
.fs-version-not-saved { color: var(--fs-ink-muted); }
.fs-version-current { color: var(--fs-accent); display: inline-flex; align-items: center; }
.fs-version-details { display: flex; flex-direction: column; gap: 2px; min-width: 0; padding: var(--fs-space-xs) var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); color: var(--fs-ink); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
.fs-version-detail-line { display: block; margin: 0; }
.fs-version-detail-label { font-weight: 600; color: var(--fs-ink-muted); }
.fs-page-chooser-note { margin: 0; padding: var(--fs-space-xs) var(--fs-space-sm); color: var(--fs-ink-muted); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
.fs-saved-mark { display: inline-flex; align-items: center; gap: 4px; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-saved-mark[data-save-state="saved"] { color: var(--fs-green); }
.fs-saved-mark[data-save-state="refused"] { color: var(--fs-danger); }
.fs-saved-mark-label { font-weight: 600; }
.fs-saved-mark-reason { color: var(--fs-ink-muted); }
@media (max-width: 767px) {
  .fs-history-panel { top: 56px; left: var(--fs-space-sm); right: var(--fs-space-sm); width: auto; max-height: calc(100vh - 72px); }
  .fs-page-chooser-menu { width: min(320px, calc(100vw - var(--fs-space-lg))); }
  .fs-page-chooser-name { max-width: 120px; }
}
`;
