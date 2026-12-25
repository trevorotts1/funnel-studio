'use client';

import * as React from 'react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { Button, LoadingCard, Tag } from '../ui/primitives';
import {
  CAF_NEEDS_ATTENTION_HINT,
  CAF_NOT_LINKED_HINT,
  CAF_STATE_LABELS,
  CHOSEN_LABEL,
  CLOUD_BROWSER_LABEL,
  CONNECTIONS_WINDOW_TITLE,
  EMPTY_MODEL_CONNECTIONS,
  KEY_VAULT_NOTE,
  MODEL_CONNECTION_KINDS,
  PASSED_TEST_LINE,
  UNLINK_WARNING,
  addModelConnection as addModelConnectionCall,
  chooseModelConnection as chooseModelConnectionCall,
  removeModelConnection as removeModelConnectionCall,
  removeQuestion,
  connectKeyPlan,
  connectionsWindowTools,
  fetchConnectionReport as fetchConnectionReportCall,
  focusableElements,
  formatContractTime,
  healthLabel,
  linkConvertAndFlow as linkConvertAndFlowCall,
  modelKindLabel,
  parseAddModelConnection,
  testModelConnection as testModelConnectionCall,
  unlinkConvertAndFlow as unlinkConvertAndFlowCall,
  type AddModelConnectionInput,
  type ConnectFocus,
  type ConnectionReport,
  type ModelConnectionKind,
} from '../../lib/connect';

// F112 — the Connections window (S-CON), mounted through F86's connect-window
// slot with { open, focus }. It shows exactly the connections of the report:
// Your model (each connection by name and kind, healthy or not, when it last
// passed, Choose, Test, Add), Convert & Flow (linked or not, last worked, Link,
// Unlink, and the plain instruction when something is missing) and Browser
// ("cloud browser"). Only an owner can change anything; the server refuses
// every other role. A pasted key leaves the field once and is never shown again.

export const CONNECT_CSS = `
.fs-connect-overlay { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; padding: var(--fs-space-lg); background-color: var(--fs-overlay); }
.fs-connect-window { box-sizing: border-box; width: 100%; max-width: 640px; max-height: 90vh; overflow-y: auto; overflow-x: hidden; display: flex; flex-direction: column; background-color: var(--fs-panel); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-panel); min-width: 0; }
.fs-connect-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--fs-space-sm); padding: var(--fs-space-md); border-bottom: 1px solid var(--fs-line); }
.fs-connect-head-text { min-width: 0; }
.fs-connect-title { margin: 0; font-size: var(--fs-text-title); color: var(--fs-ink); }
.fs-connect-checked { margin: 2px 0 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-connect-body { padding: var(--fs-space-md); display: flex; flex-direction: column; gap: var(--fs-space-lg); min-width: 0; overflow-wrap: anywhere; }
.fs-connect-section { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; }
.fs-connect-section[data-focused] { border-left: 2px solid var(--fs-accent); padding-left: var(--fs-space-sm); }
.fs-connect-section-title { margin: 0; font-size: var(--fs-text-body); font-weight: 600; color: var(--fs-ink); }
.fs-connect-desc { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-connect-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; }
.fs-connect-row { display: flex; flex-wrap: wrap; align-items: flex-start; gap: var(--fs-space-sm); padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); min-width: 0; }
.fs-connect-row[data-chosen] { border-color: var(--fs-accent); }
.fs-connect-row-main { flex: 1 1 200px; min-width: 0; display: flex; flex-direction: column; gap: var(--fs-space-xs); }
.fs-connect-row-title { display: flex; flex-wrap: wrap; align-items: center; gap: var(--fs-space-xs); min-width: 0; }
.fs-connect-name { font-weight: 600; color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-connect-kind { font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-connect-meta { font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-connect-row-actions { display: flex; flex-wrap: wrap; gap: var(--fs-space-xs); align-items: center; }
.fs-connect-test { margin: 0; font-size: var(--fs-text-label); }
.fs-connect-test-pass { color: var(--fs-green); }
.fs-connect-test-fail { color: var(--fs-danger); }
.fs-connect-note { margin: 0; font-size: var(--fs-text-label); color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-connect-caf-note { margin: 0; font-size: var(--fs-text-body); color: var(--fs-ink); overflow-wrap: anywhere; }
.fs-connect-empty { margin: 0; font-size: var(--fs-text-body); color: var(--fs-ink-muted); }
.fs-connect-error { margin: 0; font-size: var(--fs-text-label); color: var(--fs-danger); overflow-wrap: anywhere; }
.fs-connect-notice { margin: 0; font-size: var(--fs-text-label); color: var(--fs-green); }
.fs-connect-add { display: flex; }
.fs-connect-form-wrap { min-width: 0; }
.fs-connect-form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--fs-space-sm); padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); min-width: 0; }
.fs-connect-field { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-connect-field-wide { grid-column: 1 / -1; }
.fs-connect-field label { font-size: var(--fs-text-label); color: var(--fs-ink-muted); }
.fs-connect-field input, .fs-connect-field select { width: 100%; min-width: 0; min-height: var(--fs-row); padding: 0 var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); color: var(--fs-ink); font-size: var(--fs-text-body); }
.fs-connect-field input::placeholder { color: var(--fs-ink-muted); }
.fs-connect-form-actions { grid-column: 1 / -1; display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--fs-space-sm); }
.fs-connect-load-failed { display: flex; flex-direction: column; align-items: flex-start; gap: var(--fs-space-sm); }
@media (max-width: 767px) {
  .fs-connect-overlay { padding: 0; align-items: stretch; }
  .fs-connect-window { max-width: 100%; max-height: 100vh; border-radius: 0; border-left: 0; border-right: 0; }
  .fs-connect-body { padding: var(--fs-space-sm); gap: var(--fs-space-md); }
  .fs-connect-form { grid-template-columns: minmax(0, 1fr); }
  .fs-connect-row-actions { width: 100%; }
  .fs-connect-row-actions .fs-btn { flex: 1 1 auto; }
  .fs-connect-section[data-focused] { padding-left: var(--fs-space-xs); }
}
`;

export type TestOutcome = { passed: boolean; reason: string | null };

export function TestOutcomeLine({ result }: { result: TestOutcome }) {
  if (result.passed) {
    return (
      <p role="status" className="fs-connect-test fs-connect-test-pass">
        {result.reason ? `${PASSED_TEST_LINE} ${result.reason}` : PASSED_TEST_LINE}
      </p>
    );
  }
  return (
    <p role="alert" className="fs-connect-test fs-connect-test-fail">
      {`Test failed: ${result.reason ?? 'The connection test failed. Nothing was changed.'}`}
    </p>
  );
}

export type AddModelFormValues = {
  connection_name: string;
  kind: ModelConnectionKind;
  address: string;
  model: string;
  key: string;
};

export type AddModelConnectionFormProps = {
  values: AddModelFormValues;
  busy?: boolean;
  error?: string;
  onChange: (patch: Partial<AddModelFormValues>) => void;
  onSubmit: () => void;
  onCancel: () => void;
};

export function AddModelConnectionForm({
  values,
  busy = false,
  error,
  onChange,
  onSubmit,
  onCancel,
}: AddModelConnectionFormProps) {
  const base = useId();
  const nameId = `${base}-name`;
  const kindId = `${base}-kind`;
  const addressId = `${base}-address`;
  const modelId = `${base}-model`;
  const keyId = `${base}-key`;
  return (
    <form
      className="fs-connect-form"
      aria-label="Add a model connection"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy) onSubmit();
      }}
    >
      <div className="fs-connect-field">
        <label htmlFor={nameId}>Connection name</label>
        <input
          id={nameId}
          name="connection_name"
          type="text"
          value={values.connection_name}
          maxLength={120}
          required
          disabled={busy}
          autoComplete="off"
          onChange={(event) => onChange({ connection_name: event.target.value })}
        />
      </div>
      <div className="fs-connect-field">
        <label htmlFor={kindId}>Kind</label>
        <select
          id={kindId}
          name="kind"
          value={values.kind}
          disabled={busy}
          onChange={(event) => onChange({ kind: event.target.value as ModelConnectionKind })}
        >
          {MODEL_CONNECTION_KINDS.map((kind) => (
            <option key={kind} value={kind}>
              {modelKindLabel(kind)}
            </option>
          ))}
        </select>
      </div>
      <div className="fs-connect-field fs-connect-field-wide">
        <label htmlFor={addressId}>Address</label>
        <input
          id={addressId}
          name="address"
          type="url"
          value={values.address}
          maxLength={500}
          required
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          placeholder="https://"
          onChange={(event) => onChange({ address: event.target.value })}
        />
      </div>
      <div className="fs-connect-field fs-connect-field-wide">
        <label htmlFor={modelId}>Model</label>
        <input
          id={modelId}
          name="model"
          type="text"
          value={values.model}
          maxLength={200}
          required
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => onChange({ model: event.target.value })}
        />
      </div>
      <div className="fs-connect-field fs-connect-field-wide">
        <label htmlFor={keyId}>Key</label>
        <input
          id={keyId}
          name="key"
          type="password"
          value={values.key}
          maxLength={8192}
          required
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          placeholder="Paste the key here"
          onChange={(event) => onChange({ key: event.target.value })}
        />
        <p className="fs-connect-note">{KEY_VAULT_NOTE}</p>
      </div>
      {error ? (
        <p role="alert" className="fs-connect-error fs-connect-field-wide">
          {error}
        </p>
      ) : null}
      <div className="fs-connect-form-actions">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={busy}>
          {busy ? 'Adding…' : 'Add'}
        </Button>
      </div>
    </form>
  );
}

export type ConnectWindowActions = {
  fetchConnectionReport: () => Promise<ConnectionReport>;
  addModelConnection: (input: AddModelConnectionInput) => Promise<{ connection_id: string; report: ConnectionReport }>;
  chooseModelConnection: (connectionId: string) => Promise<ConnectionReport>;
  testModelConnection: (connectionId: string) => Promise<TestOutcome & { report: ConnectionReport }>;
  removeModelConnection: (connectionId: string) => Promise<ConnectionReport>;
  linkConvertAndFlow: () => Promise<ConnectionReport>;
  unlinkConvertAndFlow: () => Promise<ConnectionReport>;
};

export type ConnectionsWindowProps = {
  open: boolean;
  focus?: ConnectFocus;
  onClose?: () => void;
  // Another window is open on top: this one takes no keys, clicks or focus.
  suspended?: boolean;
  // Stand-in report for rendering without a network call; when omitted the
  // window loads GET /api/connect for the signed-in company.
  report?: ConnectionReport;
  actions?: Partial<ConnectWindowActions>;
};

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function ConnectionsWindow({ open, focus, onClose, suspended = false, report, actions }: ConnectionsWindowProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [closedLocally, setClosedLocally] = useState(false);
  const [loadedReport, setLoadedReport] = useState<ConnectionReport | null>(null);
  const [loadState, setLoadState] = useState<'idle' | 'loading' | 'ready' | 'failed'>(report ? 'ready' : 'idle');
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [form, setForm] = useState<AddModelFormValues>(() => ({
    connection_name: '',
    kind: 'provider_style',
    address: '',
    model: '',
    key: '',
  }));
  const [formError, setFormError] = useState('');
  const [testResult, setTestResult] = useState<{ connection_id: string; passed: boolean; reason: string | null } | null>(
    null,
  );
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const visible = open && !closedLocally;
  const currentReport = loadedReport ?? report ?? null;
  const loading = currentReport === null && (loadState === 'idle' || loadState === 'loading');

  const act = useMemo<ConnectWindowActions>(
    () => ({
      fetchConnectionReport: actions?.fetchConnectionReport ?? fetchConnectionReportCall,
      addModelConnection: actions?.addModelConnection ?? addModelConnectionCall,
      chooseModelConnection: actions?.chooseModelConnection ?? chooseModelConnectionCall,
      testModelConnection: actions?.testModelConnection ?? testModelConnectionCall,
      removeModelConnection: actions?.removeModelConnection ?? removeModelConnectionCall,
      linkConvertAndFlow: actions?.linkConvertAndFlow ?? linkConvertAndFlowCall,
      unlinkConvertAndFlow: actions?.unlinkConvertAndFlow ?? unlinkConvertAndFlowCall,
    }),
    [actions],
  );

  const closeWindow = useCallback(() => {
    setClosedLocally(true);
    onClose?.();
  }, [onClose]);

  useEffect(() => {
    if (open) setClosedLocally(false);
  }, [open, focus]);

  useEffect(() => {
    if (!visible || report !== undefined || loadState !== 'idle') return;
    // No cancel on cleanup: this very state change re-runs the effect, and would drop the answer.
    setLoadState('loading');
    act
      .fetchConnectionReport()
      .then((next) => {
        setLoadedReport(next);
        setLoadState('ready');
      })
      .catch((error: unknown) => {
        setLoadError(errorMessage(error, 'The connections could not be loaded right now.'));
        setLoadState('failed');
      });
  }, [visible, report, loadState, act]);

  // Open on the section named by `focus` (or the first control); give focus
  // back to the control that opened the window when it closes.
  useEffect(() => {
    if (!visible) return;
    const opener = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const dialog = dialogRef.current;
    if (dialog) {
      const target = focus ? dialog.querySelector<HTMLElement>(`[data-connect-heading="${focus}"]`) : null;
      const first = focusableElements(dialog)[0] ?? null;
      (target ?? first ?? dialog).focus();
    }
    return () => {
      opener?.focus();
    };
  }, [visible, focus]);

  // Escape closes the window; Tab and Shift+Tab wrap at its edges and stay inside.
  useEffect(() => {
    if (!visible || suspended) return;
    function onKeyDown(event: KeyboardEvent) {
      const dialog = dialogRef.current;
      if (!dialog) return;
      const nodes = focusableElements(dialog);
      const current = nodes.indexOf(document.activeElement as HTMLElement);
      const plan = connectKeyPlan(event.key, event.shiftKey, current, nodes.length);
      if (plan === 'close') {
        event.preventDefault();
        event.stopPropagation();
        closeWindow();
        return;
      }
      if (plan !== null) {
        event.preventDefault();
        if (plan >= 0 && nodes[plan]) nodes[plan].focus();
        else dialog.focus();
      }
    }
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [visible, suspended, closeWindow]);

  function clearFeedback() {
    setActionError('');
    setNotice('');
  }

  async function choose(connectionId: string) {
    if (busy) return;
    clearFeedback();
    setTestResult(null);
    setBusy(`choose:${connectionId}`);
    try {
      const next = await act.chooseModelConnection(connectionId);
      setLoadedReport(next);
      setNotice('Chosen.');
    } catch (error) {
      setActionError(errorMessage(error, 'The connection could not be chosen.'));
    } finally {
      setBusy(null);
    }
  }

  async function test(connectionId: string) {
    if (busy) return;
    clearFeedback();
    setTestResult(null);
    setBusy(`test:${connectionId}`);
    try {
      const result = await act.testModelConnection(connectionId);
      setLoadedReport(result.report);
      setTestResult({ connection_id: connectionId, passed: result.passed, reason: result.reason });
    } catch (error) {
      setActionError(errorMessage(error, 'The connection test could not run.'));
    } finally {
      setBusy(null);
    }
  }

  async function remove(connectionId: string) {
    if (busy) return;
    clearFeedback();
    setTestResult(null);
    setBusy(`remove:${connectionId}`);
    try {
      setLoadedReport(await act.removeModelConnection(connectionId));
      setConfirmRemove(null);
      setNotice('Removed. Its key is deleted.');
    } catch (error) {
      setActionError(errorMessage(error, 'The connection could not be removed.'));
    } finally {
      setBusy(null);
    }
  }

  async function submitAdd() {
    if (busy) return;
    setFormError('');
    clearFeedback();
    const parsed = parseAddModelConnection({
      connection_name: form.connection_name,
      kind: form.kind,
      address: form.address,
      model: form.model,
      key: form.key,
    });
    if (!parsed.ok) {
      setFormError(parsed.message);
      return;
    }
    setBusy('add');
    setTestResult(null);
    const kind = form.kind;
    try {
      const result = await act.addModelConnection(parsed.value);
      setLoadedReport(result.report);
      setForm({ connection_name: '', kind, address: '', model: '', key: '' });
      setAddOpen(false);
      setNotice('Added.');
    } catch (error) {
      setFormError(errorMessage(error, 'The connection could not be added.'));
    } finally {
      // The key is never kept in the page after a send attempt.
      setForm((current) => ({ ...current, key: '' }));
      setBusy(null);
    }
  }

  async function linkCaf() {
    if (busy) return;
    clearFeedback();
    setTestResult(null);
    setConfirmUnlink(false);
    setBusy('link');
    try {
      const next = await act.linkConvertAndFlow();
      setLoadedReport(next);
      setNotice('Convert & Flow linked.');
    } catch (error) {
      setActionError(errorMessage(error, 'Convert & Flow could not be linked right now.'));
    } finally {
      setBusy(null);
    }
  }

  async function unlinkCaf() {
    if (busy) return;
    clearFeedback();
    setTestResult(null);
    setBusy('unlink');
    try {
      const next = await act.unlinkConvertAndFlow();
      setLoadedReport(next);
      setConfirmUnlink(false);
      setNotice('Convert & Flow unlinked.');
    } catch (error) {
      setActionError(errorMessage(error, 'Convert & Flow could not be unlinked right now.'));
    } finally {
      setBusy(null);
    }
  }

  if (!visible) return null;

  const tools = connectionsWindowTools();
  const modelTool = tools.find((tool) => tool.kind === 'model');
  const cafTool = tools.find((tool) => tool.kind === 'convert_and_flow');
  const browserTool = tools.find((tool) => tool.kind === 'browser');
  const modelConnections = currentReport ? currentReport.model_connections : [];
  const caf = currentReport ? currentReport.convert_and_flow : null;
  const modelHeadingId = `${titleId}-model`;
  const cafHeadingId = `${titleId}-convert-and-flow`;
  const browserHeadingId = `${titleId}-browser`;
  const addFormId = `${titleId}-add-form`;

  return (
    <div className="fs-connect-overlay" data-connect-window="true" inert={suspended}>
      <style>{CONNECT_CSS}</style>
      <div
        ref={dialogRef}
        className="fs-connect-window"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy !== null || loading ? 'true' : undefined}
        tabIndex={-1}
      >
        <header className="fs-connect-head">
          <div className="fs-connect-head-text">
            <h2 id={titleId} className="fs-connect-title">
              {CONNECTIONS_WINDOW_TITLE}
            </h2>
            {currentReport ? (
              <p className="fs-connect-checked">{`Checked ${formatContractTime(currentReport.checked_at)}`}</p>
            ) : null}
          </div>
          <button type="button" className="fs-icon-btn" aria-label="Close" title="Close" onClick={closeWindow}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        <div className="fs-connect-body">
          {actionError ? (
            <p role="alert" className="fs-connect-error">
              {actionError}
            </p>
          ) : null}
          {notice ? (
            <p role="status" className="fs-connect-notice">
              {notice}
            </p>
          ) : null}

          {loading ? <LoadingCard label="Loading connections" lines={4} /> : null}

          {!loading && loadState === 'failed' && currentReport === null ? (
            <div className="fs-connect-load-failed">
              <p role="alert" className="fs-connect-error">
                {loadError || 'The connections could not be loaded right now.'}
              </p>
              <Button
                onClick={() => {
                  setLoadError('');
                  setLoadState('idle');
                }}
              >
                Try again
              </Button>
            </div>
          ) : null}

          {currentReport ? (
            <>
              <section
                className="fs-connect-section"
                aria-labelledby={modelHeadingId}
                data-connect-section="model"
                data-focused={focus === 'model' ? 'true' : undefined}
              >
                <h3
                  id={modelHeadingId}
                  className="fs-connect-section-title"
                  tabIndex={-1}
                  data-connect-heading="model"
                >
                  {modelTool ? modelTool.tool_name : 'Your model'}
                </h3>
                {modelTool ? <p className="fs-connect-desc">{modelTool.description}</p> : null}

                {modelConnections.length === 0 ? (
                  <p className="fs-connect-empty">{EMPTY_MODEL_CONNECTIONS}</p>
                ) : (
                  <ul className="fs-connect-list">
                    {modelConnections.map((connection) => {
                      const testing = busy === `test:${connection.connection_id}`;
                      const choosing = busy === `choose:${connection.connection_id}`;
                      return (
                        <li
                          key={connection.connection_id}
                          className="fs-connect-row"
                          data-connection-id={connection.connection_id}
                          data-chosen={connection.chosen ? 'true' : undefined}
                          aria-current={connection.chosen ? 'true' : undefined}
                        >
                          <div className="fs-connect-row-main">
                            <div className="fs-connect-row-title">
                              <span className="fs-connect-name">{connection.connection_name}</span>
                              <span className="fs-connect-kind">{modelKindLabel(connection.kind)}</span>
                              <Tag tone={connection.healthy ? 'green' : 'amber'}>{healthLabel(connection.healthy)}</Tag>
                              {connection.chosen ? <Tag tone="accent">{CHOSEN_LABEL}</Tag> : null}
                            </div>
                            <span className="fs-connect-meta">{`Last passed: ${formatContractTime(connection.last_passed_at)}`}</span>
                            {testResult && testResult.connection_id === connection.connection_id ? (
                              <TestOutcomeLine result={{ passed: testResult.passed, reason: testResult.reason }} />
                            ) : null}
                            {confirmRemove === connection.connection_id ? (
                              <p className="fs-connect-note" role="alert">
                                {removeQuestion(connection)}
                              </p>
                            ) : null}
                          </div>
                          <div className="fs-connect-row-actions">
                            {connection.chosen ? null : (
                              <Button
                                onClick={() => void choose(connection.connection_id)}
                                disabled={busy !== null}
                                aria-label={`Choose ${connection.connection_name}`}
                              >
                                {choosing ? 'Choosing…' : 'Choose'}
                              </Button>
                            )}
                            <Button
                              onClick={() => void test(connection.connection_id)}
                              disabled={busy !== null}
                              aria-label={`Test ${connection.connection_name}`}
                            >
                              {testing ? 'Testing…' : 'Test'}
                            </Button>
                            {confirmRemove === connection.connection_id ? (
                              <>
                                <Button
                                  variant="primary"
                                  onClick={() => void remove(connection.connection_id)}
                                  disabled={busy !== null}
                                  aria-label={`Yes, remove ${connection.connection_name}`}
                                >
                                  {busy === `remove:${connection.connection_id}` ? 'Removing…' : 'Yes, remove'}
                                </Button>
                                <Button variant="ghost" onClick={() => setConfirmRemove(null)} disabled={busy !== null}>
                                  Cancel
                                </Button>
                              </>
                            ) : (
                              <Button
                                onClick={() => {
                                  clearFeedback();
                                  setConfirmRemove(connection.connection_id);
                                }}
                                disabled={busy !== null}
                                aria-label={`Remove ${connection.connection_name}`}
                              >
                                Remove
                              </Button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}

                <div className="fs-connect-add">
                  <Button
                    onClick={() => {
                      setFormError('');
                      setAddOpen((openNow) => !openNow);
                    }}
                    aria-expanded={addOpen}
                    aria-controls={addFormId}
                    disabled={busy !== null}
                  >
                    <Plus size={14} aria-hidden="true" />
                    Add
                  </Button>
                </div>
                {addOpen ? (
                  <div id={addFormId} className="fs-connect-form-wrap">
                    <AddModelConnectionForm
                      values={form}
                      busy={busy === 'add'}
                      error={formError}
                      onChange={(patch) => setForm((current) => ({ ...current, ...patch }))}
                      onSubmit={() => void submitAdd()}
                      onCancel={() => {
                        setAddOpen(false);
                        setFormError('');
                        setForm((current) => ({ ...current, key: '' }));
                      }}
                    />
                  </div>
                ) : null}
              </section>

              {caf ? (
                <section
                  className="fs-connect-section"
                  aria-labelledby={cafHeadingId}
                  data-connect-section="convert_and_flow"
                  data-focused={focus === 'convert_and_flow' ? 'true' : undefined}
                >
                  <h3
                    id={cafHeadingId}
                    className="fs-connect-section-title"
                    tabIndex={-1}
                    data-connect-heading="convert_and_flow"
                  >
                    {cafTool ? cafTool.tool_name : 'Convert & Flow'}
                  </h3>
                  {cafTool ? <p className="fs-connect-desc">{cafTool.description}</p> : null}
                  <div className="fs-connect-row">
                    <div className="fs-connect-row-main">
                      <div className="fs-connect-row-title">
                        <Tag
                          tone={
                            caf.state === 'linked' ? 'green' : caf.state === 'needs_attention' ? 'amber' : 'neutral'
                          }
                        >
                          {CAF_STATE_LABELS[caf.state]}
                        </Tag>
                      </div>
                      <span className="fs-connect-meta">{`Last worked: ${formatContractTime(caf.last_worked_at)}`}</span>
                      {caf.note ? (
                        <p className="fs-connect-caf-note" role="note">
                          {caf.note}
                        </p>
                      ) : caf.state === 'not_linked' ? (
                        <p className="fs-connect-note">{CAF_NOT_LINKED_HINT}</p>
                      ) : caf.state === 'needs_attention' ? (
                        <p className="fs-connect-note">{CAF_NEEDS_ATTENTION_HINT}</p>
                      ) : null}
                      <p className="fs-connect-note">{UNLINK_WARNING}</p>
                    </div>
                    <div className="fs-connect-row-actions">
                      {confirmUnlink ? (
                        <>
                          <Button
                            variant="primary"
                            onClick={() => void unlinkCaf()}
                            disabled={busy !== null}
                            aria-label="Unlink Convert & Flow"
                          >
                            {busy === 'unlink' ? 'Unlinking…' : 'Unlink Convert & Flow'}
                          </Button>
                          <Button variant="ghost" onClick={() => setConfirmUnlink(false)} disabled={busy !== null}>
                            Cancel
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button
                            onClick={() => void linkCaf()}
                            disabled={busy !== null}
                            aria-label="Link Convert & Flow"
                          >
                            {busy === 'link' ? 'Linking…' : 'Link'}
                          </Button>
                          <Button
                            onClick={() => {
                              setConfirmUnlink(true);
                              setActionError('');
                              setNotice('');
                            }}
                            disabled={busy !== null || caf.state === 'not_linked'}
                            aria-label="Unlink Convert & Flow"
                          >
                            Unlink
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                </section>
              ) : null}

              <section
                className="fs-connect-section"
                aria-labelledby={browserHeadingId}
                data-connect-section="browser"
                data-focused={focus === 'browser' ? 'true' : undefined}
              >
                <h3
                  id={browserHeadingId}
                  className="fs-connect-section-title"
                  tabIndex={-1}
                  data-connect-heading="browser"
                >
                  {browserTool ? browserTool.tool_name : 'Browser'}
                </h3>
                {browserTool ? <p className="fs-connect-desc">{browserTool.description}</p> : null}
                <div className="fs-connect-row" data-browser-lane={currentReport.browser.lane}>
                  <div className="fs-connect-row-main">
                    <div className="fs-connect-row-title">
                      <Tag tone="green">{CLOUD_BROWSER_LABEL}</Tag>
                    </div>
                  </div>
                </div>
              </section>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
