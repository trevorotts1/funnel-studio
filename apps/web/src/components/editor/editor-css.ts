// F80's editor styles. Every colour and size comes from F65's token variables;
// no colour is written here. The three widths (full, 820, 390 in an outline)
// and the phone form of the top bar are set here.

export const EDITOR_CSS = `
.fs-editor { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; width: 100%; }
.fs-editor-topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); min-width: 0; }
.fs-editor-topbar-group { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); min-width: 0; }
.fs-editor-btn-on { color: var(--fs-ink); border-color: var(--fs-accent); background-color: var(--fs-accent-soft); }
.fs-editor-disclosure { position: relative; display: inline-flex; align-items: center; min-width: 0; }
.fs-editor-disclosure > summary { display: inline-flex; align-items: center; gap: var(--fs-space-xs); list-style: none; min-height: var(--fs-row); padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-label); cursor: pointer; white-space: nowrap; }
.fs-editor-disclosure > summary::-webkit-details-marker { display: none; }
.fs-editor-disclosure[open] > summary { border-color: var(--fs-accent); }
.fs-editor-panel { position: absolute; top: calc(100% + var(--fs-space-xs)); left: 0; z-index: 30; display: flex; flex-direction: column; gap: var(--fs-space-sm); width: min(380px, calc(100vw - var(--fs-space-xxl))); max-height: 60vh; overflow: auto; padding: var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink); font-size: var(--fs-text-body); overflow-wrap: anywhere; }
.fs-editor-panel-title { margin: 0; font-size: var(--fs-text-label); font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: var(--fs-ink-muted); }
.fs-editor-panel-row { margin: 0; display: flex; flex-wrap: wrap; gap: var(--fs-space-xs); }
.fs-editor-panel-label { color: var(--fs-ink-muted); font-size: var(--fs-text-label); }
.fs-editor-panel-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: var(--fs-space-xs); }
.fs-editor-panel-list li { display: flex; flex-direction: column; gap: 2px; padding: var(--fs-space-xs) var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); }
.fs-editor-check-name { font-weight: 600; overflow-wrap: anywhere; }
.fs-editor-check-state { font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-editor-check-state[data-passed="false"] { color: var(--fs-danger); }
.fs-editor-check-reason { font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-editor-seg { display: inline-flex; align-items: center; min-width: 0; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); overflow: hidden; }
.fs-editor-seg-btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--fs-space-xs); min-height: calc(var(--fs-row) - 2px); padding: 0 var(--fs-space-sm); color: var(--fs-ink-muted); font-size: var(--fs-text-label); white-space: nowrap; }
.fs-editor-seg-btn + .fs-editor-seg-btn { border-left: 1px solid var(--fs-line); }
.fs-editor-seg-btn:hover { color: var(--fs-ink); }
.fs-editor-seg-btn-on { color: var(--fs-ink); font-weight: 700; background-color: var(--fs-accent-soft); box-shadow: inset 0 0 0 1px var(--fs-accent); }
.fs-editor-publish-state { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-editor-publish-state[data-publish-state="needs_yes"], .fs-editor-publish-state[data-publish-state="waiting"] { color: var(--fs-amber); font-weight: 600; }
.fs-editor-ask-error { margin: 0; font-size: var(--fs-text-label); color: var(--fs-danger); overflow-wrap: anywhere; }
.fs-editor-workspace { display: flex; justify-content: center; align-items: flex-start; gap: var(--fs-space-sm); min-width: 0; width: 100%; }
.fs-editor-device { min-width: 0; }
.fs-editor-device-desktop { width: 100%; }
.fs-editor-device-tablet { width: 820px; max-width: 100%; margin: 0 auto; }
/* The phone outline adds 2 x (2px border + 10px padding) around a 390px page. */
.fs-editor-device-phone { width: 414px; max-width: 100%; margin: 0 auto; }
.fs-editor-outline { width: 100%; min-width: 0; }
.fs-editor-phone-outline { width: 100%; padding: 10px; border: 2px solid var(--fs-line); border-radius: 36px; background-color: var(--fs-panel-raised); }
.fs-editor-frame { display: block; width: 100%; min-width: 0; border: 0; border-radius: 0; background-color: var(--fs-panel-raised); }
.fs-editor-device-desktop .fs-editor-frame { min-height: 70vh; outline: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); }
.fs-editor-device-tablet .fs-editor-frame { min-height: 70vh; outline: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); }
.fs-editor-device-phone .fs-editor-frame { min-height: 620px; border: 0; border-radius: 26px; }
.fs-editor-overlay { position: absolute; inset: 0; pointer-events: none; }
/* The parts are laid over the page, so only their own controls may take a press meant for it. */
.fs-editor-overlay > * { pointer-events: none; }
.fs-editor-overlay > * > * { pointer-events: auto; }
.fs-editor-stage { position: relative; min-width: 0; }
.fs-editor-loading { display: flex; align-items: center; justify-content: center; width: 100%; padding: var(--fs-space-xxl) 0; }
.fs-editor-loading .fs-loading-card { width: min(360px, 100%); }
.fs-editor-failed { display: flex; flex-direction: column; align-items: center; gap: var(--fs-space-sm); padding: var(--fs-space-xxl) var(--fs-space-md); text-align: center; color: var(--fs-ink); }
.fs-editor-failed-title { margin: 0; font-size: var(--fs-text-title); font-weight: 600; }
.fs-editor-failed-reason { margin: 0; color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-editor-notice { margin: 0; padding: var(--fs-space-sm) var(--fs-space-md); border: 1px solid var(--fs-amber); border-radius: var(--fs-radius-small); background-color: var(--fs-amber-soft); color: var(--fs-ink); font-size: var(--fs-text-body); overflow-wrap: anywhere; }
.fs-editor-not-product { display: flex; flex-direction: column; align-items: center; gap: var(--fs-space-md); padding: var(--fs-space-xl) var(--fs-space-md); text-align: center; min-width: 0; }
.fs-editor-not-product-title { margin: 0; font-size: var(--fs-text-title); font-weight: 600; overflow-wrap: anywhere; }
.fs-editor-not-product-picture { display: block; max-width: 100%; height: auto; border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); }
.fs-editor-not-product-line { margin: 0; color: var(--fs-ink-muted); overflow-wrap: anywhere; }
@media (max-width: 767px) {
  .fs-editor-topbar { align-items: flex-start; }
  .fs-editor-topbar-group { flex: 1 1 auto; }
  .fs-editor-topbar-group:first-child { flex-basis: 100%; }
  .fs-editor-devices { display: none; }
  .fs-editor-panel { width: min(340px, calc(100vw - var(--fs-space-xl))); }
  .fs-editor-device-phone .fs-editor-frame { min-height: 520px; }
}
`;
