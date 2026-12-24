'use client';

import * as React from 'react';
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  Calendar,
  CreditCard,
  Globe,
  Image as ImageIcon,
  Layers,
  Megaphone,
  PenTool,
  Search,
  Sparkles,
  Tag as TagGlyph,
} from 'lucide-react';
import {
  BRAIN_TABS,
  MEMORY_BLOCKS,
  NOTE_TEXT_MAX,
  createBrainNote,
  deleteBrainNote,
  fetchBrainSnapshot,
  filterBrainTools,
  linkActionForTool,
  normalizeBrainTab,
  normalizeNoteText,
  nothingLinked,
  stepBrainTab,
  updateBrainNote,
  type BrainSnapshot,
  type BrainTabId,
  type BrainToolKind,
  type BrainToolView,
  type LinkState,
  type NoteScope,
  type NoteView,
} from '../../lib/brain';
import { Button, EmptyState, LoadingCard, Tag, Window } from '../ui/primitives';

export type BrainApi = {
  createNote: (input: { scope: NoteScope; text: string }) => Promise<NoteView>;
  updateNote: (noteId: string, text: string) => Promise<NoteView>;
  deleteNote: (noteId: string) => Promise<void>;
};

export type BrainInitialSnapshot = {
  tools?: readonly BrainToolView[];
  notes?: readonly NoteView[];
  can_edit_notes?: boolean;
};

export type BrainScreenProps = {
  initial_tab?: BrainTabId | string | null;
  initial_snapshot?: BrainInitialSnapshot;
  load?: () => Promise<BrainSnapshot>;
  api?: Partial<BrainApi>;
  // F87's Skills and Knowledge tabs through the brain-skills-knowledge slot.
  skills_knowledge?: (props: { active_tab: 'skills' | 'knowledge' }) => ReactNode;
  // F112's Connections window through the connect-window slot.
  connect_window?: (props: {
    open: boolean;
    focus: 'model' | 'convert_and_flow' | 'browser';
    on_close: () => void;
  }) => ReactNode;
};

export const BRAIN_CSS = `
.fs-brain { display: flex; flex-direction: column; gap: var(--fs-space-md); min-width: 0; }
.fs-brain-head { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; }
.fs-brain-title { margin: 0; font-size: var(--fs-text-title); font-weight: 700; }
.fs-brain-tabs { min-width: 0; }
.fs-brain-tab { white-space: nowrap; }
.fs-brain-panel { min-width: 0; }
.fs-brain-conn-grid { display: grid; grid-template-columns: minmax(0, 280px) minmax(0, 1fr); gap: var(--fs-space-md); align-items: start; min-width: 0; }
.fs-brain-conn-list { display: flex; flex-direction: column; gap: var(--fs-space-sm); min-width: 0; }
.fs-brain-search { display: flex; align-items: center; gap: var(--fs-space-xs); padding: 0 var(--fs-space-sm); min-height: var(--fs-row); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-ink-muted); min-width: 0; }
.fs-brain-search:focus-within { border-color: var(--fs-accent); }
.fs-brain-search input { flex: 1 1 auto; min-width: 0; width: 100%; border: 0; background-color: transparent; color: var(--fs-ink); }
.fs-brain-tools { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-brain-tool { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--fs-space-xs); min-width: 0; padding: var(--fs-space-xs); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); }
.fs-brain-tool.is-selected { border-color: var(--fs-accent); background-color: var(--fs-panel-raised); }
.fs-brain-tool-main { flex: 1 1 150px; min-width: 0; display: flex; align-items: center; gap: var(--fs-space-sm); text-align: left; min-height: var(--fs-row); color: var(--fs-ink); }
.fs-brain-tool-icon { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); color: var(--fs-accent); flex: none; }
.fs-brain-tool-text { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; min-width: 0; }
.fs-brain-tool-name { font-weight: 600; overflow-wrap: anywhere; }
.fs-brain-tool-btn { flex: none; }
.fs-brain-muted { margin: 0; color: var(--fs-ink-muted); }
.fs-brain-conn-detail { min-width: 0; }
.fs-brain-detail { display: flex; flex-direction: column; align-items: flex-start; gap: var(--fs-space-xs); padding: var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); min-width: 0; }
.fs-brain-detail-icon { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; border-radius: var(--fs-radius-small); background-color: var(--fs-panel); color: var(--fs-accent); }
.fs-brain-detail-name { margin: 0; font-size: var(--fs-text-body); font-weight: 700; }
.fs-brain-detail-desc { margin: 0; color: var(--fs-ink-muted); overflow-wrap: anywhere; }
.fs-brain-link-text { margin: 0 0 var(--fs-space-sm); overflow-wrap: anywhere; }
.fs-brain-memory { display: flex; flex-direction: column; gap: var(--fs-space-md); min-width: 0; }
.fs-brain-memory-block { display: flex; flex-direction: column; gap: var(--fs-space-sm); padding: var(--fs-space-md); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel-raised); min-width: 0; }
.fs-brain-memory-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; }
.fs-brain-memory-title { margin: 0; font-size: var(--fs-text-body); font-weight: 700; }
.fs-brain-memory-line { margin: 0; color: var(--fs-ink-muted); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
.fs-brain-notes { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-brain-note { display: flex; flex-direction: column; gap: var(--fs-space-xs); padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); min-width: 0; }
.fs-brain-note-text { margin: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.fs-brain-note-actions { display: flex; align-items: center; gap: var(--fs-space-xs); flex-wrap: wrap; }
.fs-brain-editor { display: flex; flex-direction: column; gap: var(--fs-space-xs); min-width: 0; }
.fs-brain-textarea { width: 100%; max-width: 100%; min-height: 72px; padding: var(--fs-space-sm); border: 1px solid var(--fs-line); border-radius: var(--fs-radius-small); background-color: var(--fs-panel); color: var(--fs-ink); resize: vertical; }
.fs-brain-editor-row { display: flex; align-items: center; justify-content: space-between; gap: var(--fs-space-sm); flex-wrap: wrap; min-width: 0; }
.fs-brain-editor-actions { display: flex; align-items: center; gap: var(--fs-space-xs); flex-wrap: wrap; }
.fs-brain-count { color: var(--fs-ink-muted); font-size: var(--fs-text-label); }
.fs-brain-error { margin: 0; color: var(--fs-amber); font-size: var(--fs-text-label); overflow-wrap: anywhere; }
.fs-brain-notice { margin: 0; color: var(--fs-green); font-size: var(--fs-text-label); }
.fs-brain .fs-slot { min-width: 0; }
@media (max-width: 767px) {
  .fs-brain-tabs { flex-wrap: nowrap; overflow-x: auto; }
  .fs-brain-conn-grid { grid-template-columns: minmax(0, 1fr); }
  .fs-brain-memory-head { align-items: stretch; }
}
`;

const TOOL_ICONS: Record<BrainToolKind, React.ComponentType<React.SVGProps<SVGSVGElement> & { size?: number }>> = {
  convert_and_flow: Layers,
  ad_accounts: Megaphone,
  google_tag_manager: TagGlyph,
  media_tools: ImageIcon,
  calendar_links: Calendar,
  payment_links: CreditCard,
  figma: PenTool,
  model: Sparkles,
  browser: Globe,
};

function BrainToolIcon({ kind, size = 14 }: { kind: BrainToolKind; size?: number }) {
  const Icon = TOOL_ICONS[kind] ?? Sparkles;
  return <Icon size={size} aria-hidden="true" />;
}

const STATE_TONE: Record<LinkState, 'neutral' | 'green' | 'amber'> = {
  linked: 'green',
  not_linked: 'neutral',
  needs_attention: 'amber',
};

const DEFAULT_API: BrainApi = {
  createNote: (input) => createBrainNote(input),
  updateNote: (noteId, text) => updateBrainNote(noteId, text),
  deleteNote: (noteId) => deleteBrainNote(noteId),
};

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function ConnectionsTab({
  tools,
  onOpenLink,
}: {
  tools: readonly BrainToolView[];
  onOpenLink: (tool: BrainToolView) => void;
}) {
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const filtered = filterBrainTools(tools, query);
  const empty = nothingLinked(tools);
  const selected =
    tools.find((tool) => tool.tool_id === selectedId) ??
    tools.find((tool) => tool.state === 'linked') ??
    tools[0] ??
    null;

  return (
    <div className="fs-brain-conn-grid">
      <div className="fs-brain-conn-list">
        <label className="fs-brain-search">
          <Search size={14} aria-hidden="true" />
          <span className="sr-only">Search tools</span>
          <input
            type="search"
            value={query}
            placeholder="Search tools"
            aria-label="Search tools"
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        {tools.length === 0 ? (
          <p className="fs-brain-muted">No tools to show.</p>
        ) : filtered.length === 0 ? (
          <p className="fs-brain-muted">No tools match.</p>
        ) : (
          <ul className="fs-brain-tools" role="list">
            {filtered.map((tool) => (
              <li
                key={tool.tool_id}
                className={selected && selected.tool_id === tool.tool_id ? 'fs-brain-tool is-selected' : 'fs-brain-tool'}
              >
                <button
                  type="button"
                  className="fs-brain-tool-main"
                  aria-pressed={selected?.tool_id === tool.tool_id}
                  onClick={() => setSelectedId(tool.tool_id)}
                >
                  <span className="fs-brain-tool-icon">
                    <BrainToolIcon kind={tool.kind} />
                  </span>
                  <span className="fs-brain-tool-text">
                    <span className="fs-brain-tool-name">{tool.tool_name}</span>
                    <Tag tone={STATE_TONE[tool.state]}>{tool.state_word}</Tag>
                  </span>
                </button>
                <Button
                  className="fs-brain-tool-btn"
                  aria-label={`Link ${tool.tool_name}`}
                  onClick={() => onOpenLink(tool)}
                >
                  Link
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="fs-brain-conn-detail">
        {tools.length === 0 ? (
          <EmptyState title="Nothing is linked yet." />
        ) : empty ? (
          <EmptyState
            title="Nothing is linked yet."
            action={
              <Button variant="primary" onClick={() => onOpenLink(tools[0])}>
                Link a tool
              </Button>
            }
          />
        ) : selected ? (
          <div className="fs-brain-detail">
            <span className="fs-brain-detail-icon">
              <BrainToolIcon kind={selected.kind} size={22} />
            </span>
            <h2 className="fs-brain-detail-name">{selected.tool_name}</h2>
            <Tag tone={STATE_TONE[selected.state]}>{selected.state_word}</Tag>
            <p className="fs-brain-detail-desc">{selected.description}</p>
            <Button
              variant="primary"
              aria-label={`Link ${selected.tool_name} from details`}
              onClick={() => onOpenLink(selected)}
            >
              Link
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function NoteEditor({
  id,
  label,
  value,
  onChange,
  onSave,
  onCancel,
  busy,
  error,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (text: string) => void;
  onSave: () => void;
  onCancel: () => void;
  busy: boolean;
  error: string;
}) {
  return (
    <div className="fs-brain-editor">
      <label className="sr-only" htmlFor={id}>
        {label}
      </label>
      <textarea
        id={id}
        className="fs-brain-textarea"
        rows={3}
        maxLength={NOTE_TEXT_MAX}
        value={value}
        aria-describedby={`${id}-count`}
        onChange={(event) => onChange(event.target.value.slice(0, NOTE_TEXT_MAX))}
      />
      <div className="fs-brain-editor-row">
        <span id={`${id}-count`} className="fs-brain-count">
          {value.length} of {NOTE_TEXT_MAX}
        </span>
        <div className="fs-brain-editor-actions">
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={onSave} disabled={busy || value.trim().length === 0}>
            {busy ? 'Saving' : 'Save'}
          </Button>
        </div>
      </div>
      {error ? (
        <p className="fs-brain-error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function MemoryTab({
  notes,
  can_edit,
  onCreate,
  onUpdate,
  onRemove,
}: {
  notes: readonly NoteView[];
  can_edit: boolean;
  onCreate: (scope: NoteScope, text: string) => Promise<void>;
  onUpdate: (noteId: string, text: string) => Promise<void>;
  onRemove: (noteId: string) => Promise<void>;
}) {
  const [editing, setEditing] = useState<
    | { mode: 'add'; scope: NoteScope }
    | { mode: 'edit'; scope: NoteScope; note_id: string }
    | null
  >(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [blockError, setBlockError] = useState('');
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  function startAdd(scope: NoteScope) {
    setEditing({ mode: 'add', scope });
    setDraft('');
    setError('');
    setBlockError('');
    setNotice('');
    setConfirming(null);
  }

  function startEdit(note: NoteView) {
    setEditing({ mode: 'edit', scope: note.scope, note_id: note.note_id });
    setDraft(note.text);
    setError('');
    setBlockError('');
    setNotice('');
    setConfirming(null);
  }

  function cancel() {
    setEditing(null);
    setDraft('');
    setError('');
  }

  async function save() {
    if (!editing) return;
    const text = normalizeNoteText(draft);
    if (!text) {
      setError(`A note needs 1 to ${NOTE_TEXT_MAX} characters.`);
      return;
    }
    setBusy(true);
    setError('');
    try {
      if (editing.mode === 'add') await onCreate(editing.scope, text);
      else await onUpdate(editing.note_id, text);
      setEditing(null);
      setDraft('');
      setNotice('Saved.');
    } catch (cause) {
      setError(errorText(cause, 'That note could not be saved.'));
    } finally {
      setBusy(false);
    }
  }

  async function remove(noteId: string) {
    setBusy(true);
    setBlockError('');
    try {
      await onRemove(noteId);
      setConfirming(null);
      setNotice('Removed.');
    } catch (cause) {
      setBlockError(errorText(cause, 'That note could not be removed.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fs-brain-memory">
      {can_edit ? null : <p className="fs-brain-muted">Only the signed-in owner can change notes.</p>}
      {notice ? (
        <p className="fs-brain-notice" role="status">
          {notice}
        </p>
      ) : null}
      {blockError ? (
        <p className="fs-brain-error" role="alert">
          {blockError}
        </p>
      ) : null}
      {MEMORY_BLOCKS.map((block) => {
        const blockNotes = notes.filter((note) => note.scope === block.scope);
        const adding = editing?.mode === 'add' && editing.scope === block.scope;
        return (
          <section
            key={block.scope}
            className="fs-brain-memory-block"
            aria-labelledby={`fs-brain-memory-${block.scope}`}
          >
            <header className="fs-brain-memory-head">
              <div>
                <h2 id={`fs-brain-memory-${block.scope}`} className="fs-brain-memory-title">
                  {block.title}
                </h2>
                <p className="fs-brain-memory-line">{block.line}</p>
              </div>
              {can_edit ? (
                <Button aria-describedby={`fs-brain-memory-${block.scope}`} onClick={() => startAdd(block.scope)}>
                  Add a note
                </Button>
              ) : null}
            </header>
            {adding ? (
              <NoteEditor
                id={`fs-brain-editor-add-${block.scope}`}
                label={`New note for ${block.title}`}
                value={draft}
                onChange={setDraft}
                onSave={save}
                onCancel={cancel}
                busy={busy}
                error={error}
              />
            ) : null}
            {blockNotes.length === 0 ? (
              <EmptyState title="No notes yet" />
            ) : (
              <ul className="fs-brain-notes" role="list">
                {blockNotes.map((note) => {
                  const editingThis = editing?.mode === 'edit' && editing.note_id === note.note_id;
                  return (
                    <li key={note.note_id} className="fs-brain-note">
                      {editingThis ? (
                        <NoteEditor
                          id={`fs-brain-editor-${note.note_id}`}
                          label={`Change note in ${block.title}`}
                          value={draft}
                          onChange={setDraft}
                          onSave={save}
                          onCancel={cancel}
                          busy={busy}
                          error={error}
                        />
                      ) : (
                        <>
                          <p className="fs-brain-note-text">{note.text}</p>
                          {can_edit ? (
                            <div className="fs-brain-note-actions">
                              <Button variant="ghost" onClick={() => startEdit(note)}>
                                Change
                              </Button>
                              {confirming === note.note_id ? (
                                <>
                                  <Button variant="ghost" onClick={() => setConfirming(null)} disabled={busy}>
                                    Cancel
                                  </Button>
                                  <Button variant="primary" onClick={() => remove(note.note_id)} disabled={busy}>
                                    Remove
                                  </Button>
                                </>
                              ) : (
                                <Button variant="ghost" onClick={() => setConfirming(note.note_id)}>
                                  Remove
                                </Button>
                              )}
                            </div>
                          ) : null}
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        );
      })}
    </div>
  );
}

export function BrainScreen({
  initial_tab = 'connections',
  initial_snapshot,
  load,
  api,
  skills_knowledge,
  connect_window,
}: BrainScreenProps) {
  const seeded = initial_snapshot !== undefined;
  const [activeTab, setActiveTab] = useState<BrainTabId>(() => normalizeBrainTab(initial_tab));
  const [tools, setTools] = useState<BrainToolView[]>(() => [...(initial_snapshot?.tools ?? [])]);
  const [toolsMessage, setToolsMessage] = useState('');
  const [notes, setNotes] = useState<NoteView[]>(() => [...(initial_snapshot?.notes ?? [])]);
  const [canEdit, setCanEdit] = useState<boolean>(() => initial_snapshot?.can_edit_notes ?? true);
  const [loading, setLoading] = useState(!seeded);
  const [loadError, setLoadError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const [linkDialog, setLinkDialog] = useState<{ tool: BrainToolView; sentence: string } | null>(null);
  const [connectWindow, setConnectWindow] = useState<{
    open: boolean;
    focus: 'model' | 'convert_and_flow' | 'browser';
  }>({ open: false, focus: 'convert_and_flow' });
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeApi: BrainApi = { ...DEFAULT_API, ...(api ?? {}) };

  useEffect(() => {
    if (seeded) return;
    let cancelled = false;
    setLoading(true);
    setLoadError('');
    const loader = load ?? fetchBrainSnapshot;
    loader()
      .then((snapshot) => {
        if (cancelled) return;
        setTools(Array.isArray(snapshot.tools) ? [...snapshot.tools] : []);
        setToolsMessage(snapshot.tools_message ?? '');
        setNotes(Array.isArray(snapshot.notes) ? [...snapshot.notes] : []);
        setCanEdit(snapshot.can_edit_notes === true);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setLoadError(errorText(error, 'Brain could not be loaded.'));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seeded, reloadKey]);

  function selectTab(tab: BrainTabId) {
    setActiveTab(tab);
    if (typeof window !== 'undefined') {
      try {
        const url = new URL(window.location.href);
        url.searchParams.set('tab', tab);
        window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
      } catch {
        // The tab still opens when the browser will not change its address.
      }
    }
  }

  function onTabKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>, current: BrainTabId) {
    const next = stepBrainTab(current, event.key);
    if (!next) return;
    event.preventDefault();
    const index = BRAIN_TABS.findIndex((tab) => tab.id === next);
    selectTab(next);
    tabRefs.current[index]?.focus();
  }

  function openLink(tool: BrainToolView) {
    const action = linkActionForTool(tool);
    if (action.kind === 'connections_window') {
      setLinkDialog(null);
      setConnectWindow({ open: true, focus: action.focus });
    } else {
      setConnectWindow((previous) => (previous.open ? { ...previous, open: false } : previous));
      setLinkDialog({ tool, sentence: action.sentence });
    }
  }

  function closeConnectWindow() {
    setConnectWindow((previous) => ({ ...previous, open: false }));
  }

  async function handleCreateNote(scope: NoteScope, text: string) {
    const saved = await activeApi.createNote({ scope, text });
    setNotes((previous) => [saved, ...previous]);
  }

  async function handleUpdateNote(noteId: string, text: string) {
    const saved = await activeApi.updateNote(noteId, text);
    setNotes((previous) => previous.map((note) => (note.note_id === noteId ? saved : note)));
  }

  async function handleRemoveNote(noteId: string) {
    await activeApi.deleteNote(noteId);
    setNotes((previous) => previous.filter((note) => note.note_id !== noteId));
  }

  const activeLabel = BRAIN_TABS.find((tab) => tab.id === activeTab)?.label ?? 'Brain';

  return (
    <div className="fs-brain" data-screen="brain" data-tab={activeTab}>
      <style>{BRAIN_CSS}</style>
      <header className="fs-brain-head">
        <h1 className="fs-brain-title">Brain</h1>
        <div className="fs-tabs fs-brain-tabs" role="tablist" aria-label="Brain">
          {BRAIN_TABS.map((tab, index) => (
            <button
              key={tab.id}
              ref={(element) => {
                tabRefs.current[index] = element;
              }}
              type="button"
              role="tab"
              id={`fs-brain-tab-${tab.id}`}
              aria-selected={activeTab === tab.id}
              aria-controls={`fs-brain-panel-${tab.id}`}
              tabIndex={0}
              className={activeTab === tab.id ? 'fs-tab fs-tab-active fs-brain-tab' : 'fs-tab fs-brain-tab'}
              onClick={() => selectTab(tab.id)}
              onKeyDown={(event) => onTabKeyDown(event, tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </header>

      {loading ? (
        <LoadingCard label="Loading Brain" lines={4} />
      ) : loadError ? (
        <EmptyState
          title="Brain could not be loaded."
          description={loadError}
          action={<Button onClick={() => setReloadKey((count) => count + 1)}>Try again</Button>}
        />
      ) : (
        <section
          id={`fs-brain-panel-${activeTab}`}
          role="tabpanel"
          aria-labelledby={`fs-brain-tab-${activeTab}`}
          className="fs-brain-panel"
        >
          {activeTab === 'connections' && toolsMessage ? (
            <EmptyState
              title="Connections could not be loaded."
              description={toolsMessage}
              action={<Button onClick={() => setReloadKey((count) => count + 1)}>Try again</Button>}
            />
          ) : activeTab === 'connections' ? (
            <ConnectionsTab tools={tools} onOpenLink={openLink} />
          ) : null}
          {activeTab === 'skills' || activeTab === 'knowledge' ? (
            skills_knowledge ? (
              <div id="fs-slot-brain-skills-knowledge" data-slot="brain-skills-knowledge" className="fs-slot">
                {skills_knowledge({ active_tab: activeTab })}
              </div>
            ) : (
              <EmptyState
                title={`${activeLabel} is not folded in yet.`}
                description="Its piece adds this tab when it is folded in."
              />
            )
          ) : null}
          {activeTab === 'memory' ? (
            <MemoryTab
              notes={notes}
              can_edit={canEdit}
              onCreate={handleCreateNote}
              onUpdate={handleUpdateNote}
              onRemove={handleRemoveNote}
            />
          ) : null}
        </section>
      )}

      {linkDialog ? (
        <Window
          title={`Link ${linkDialog.tool.tool_name}`}
          open
          onClose={() => setLinkDialog(null)}
          footer={<Button onClick={() => setLinkDialog(null)}>Close</Button>}
        >
          <p className="fs-brain-link-text">Give this sentence to your agent:</p>
          <p className="fs-brain-link-text">{linkDialog.sentence}</p>
        </Window>
      ) : null}

      <div id="fs-slot-connect-window" data-slot="connect-window" className="fs-slot">
        {connect_window ? (
          connect_window({ open: connectWindow.open, focus: connectWindow.focus, on_close: closeConnectWindow })
        ) : connectWindow.open ? (
          <Window
            title="Connections"
            open
            onClose={closeConnectWindow}
            footer={<Button onClick={closeConnectWindow}>Close</Button>}
          >
            <EmptyState
              title="The Connections window is not folded in yet."
              description="Its piece adds the window when it is folded in."
            />
          </Window>
        ) : null}
      </div>
    </div>
  );
}
