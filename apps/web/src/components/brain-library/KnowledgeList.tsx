'use client';

import * as React from 'react';
import { useEffect, useReducer, useRef, useState, type ChangeEvent } from 'react';
import {
  ADD_FILE_LABEL,
  ADD_FILE_NOTE,
  CHANGE_BY_ASKING_LINE,
  NO_REMOVAL_PROMPT,
  REMOVE_CONFIRM_QUESTION,
  addKnowledgeFile,
  canConfirmRemoval,
  removalPromptReducer,
  removeKnowledgeFile,
  sortKnowledgeFiles,
  type AddFileUploader,
  type KnowledgeFileRecord,
  type KnowledgeItem,
  type KnowledgeView,
} from '../../lib/library';
import { Button, Chip, EmptyState, Tag } from '../ui/primitives';

// F87 — the Knowledge tab body (S7): what the agent may read about this
// company. The offer and audiences come from phase one's intake records (F06),
// the brand's colours and logo from the brand facts on file, and the files the
// owner gave through the existing uploader (F108), whose allowed types and size
// limits are not repeated or changed here.

export type KnowledgeListProps = {
  knowledge: KnowledgeView;
  headers?: Record<string, string>;
  on_add_file?: AddFileUploader;
  on_remove_file?: (fileId: string) => Promise<void>;
  on_reload?: () => Promise<void>;
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileMeta(file: KnowledgeFileRecord): string {
  const parts: string[] = [];
  if (file.mime_type) parts.push(file.mime_type);
  if (file.bytes !== null) parts.push(formatBytes(file.bytes));
  return parts.join(' · ');
}

function FactRows({ items }: { items: readonly KnowledgeItem[] }) {
  return (
    <dl className="fs-library-facts">
      {items.map((item, index) => (
        <React.Fragment key={`${item.label}-${index}`}>
          <dt className="fs-library-fact-label">{item.label}</dt>
          <dd className="fs-library-fact-value">
            {item.value}
            {item.note ? <span className="fs-library-note"> ({item.note})</span> : null}
          </dd>
        </React.Fragment>
      ))}
    </dl>
  );
}

export function KnowledgeList({
  knowledge,
  headers,
  on_add_file,
  on_remove_file,
  on_reload,
}: KnowledgeListProps) {
  const { offer, audiences, brand } = knowledge;
  const [files, setFiles] = useState<KnowledgeFileRecord[]>(knowledge.files);
  const [prompt, dispatch] = useReducer(removalPromptReducer, NO_REMOVAL_PROMPT);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);
  const confirmingRef = useRef<string | null>(null);

  useEffect(() => {
    setFiles(knowledge.files);
  }, [knowledge.files]);

  const offerRows: KnowledgeItem[] = [];
  if (offer.name) offerRows.push({ label: 'Name', value: offer.name, note: null });
  if (offer.primary_action) offerRows.push({ label: 'Next step', value: offer.primary_action, note: null });
  if (offer.quality_outcome) offerRows.push({ label: 'What shows it worked', value: offer.quality_outcome, note: null });
  if (offer.terms) offerRows.push({ label: 'Terms', value: offer.terms, note: null });
  offerRows.push(...offer.details);

  const hasBrand =
    brand.colours.length > 0 ||
    brand.logo !== null ||
    brand.voice !== null ||
    brand.descriptors.length > 0;

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || uploading) return;
    setUploading(true);
    setNotice('');
    const outcome = await addKnowledgeFile(file, on_add_file);
    if (outcome.ok) {
      if (outcome.file) {
        const added = outcome.file;
        setFiles((current) => sortKnowledgeFiles([added, ...current.filter((row) => row.file_id !== added.file_id)]));
      } else if (on_reload) {
        await on_reload();
      }
    } else {
      setNotice(outcome.message);
    }
    setUploading(false);
  }

  async function confirmRemove(fileId: string) {
    if (confirmingRef.current !== null) return;
    if (!canConfirmRemoval(prompt, fileId)) return;
    confirmingRef.current = fileId;
    dispatch({ type: 'confirm', file_id: fileId });
    setNotice('');
    try {
      if (on_remove_file) {
        await on_remove_file(fileId);
      } else {
        await removeKnowledgeFile(fileId, headers);
      }
      dispatch({ type: 'done', file_id: fileId });
      setFiles((current) => current.filter((row) => row.file_id !== fileId));
    } catch (error) {
      dispatch({ type: 'failed', file_id: fileId });
      setNotice(error instanceof Error && error.message ? error.message : 'That file could not be removed.');
    } finally {
      confirmingRef.current = null;
    }
  }

  return (
    <div className="fs-library-section" data-library-list="knowledge">
      <p className="fs-library-note">{CHANGE_BY_ASKING_LINE}</p>

      <section className="fs-library-section" aria-labelledby="fs-knowledge-offer-title" data-knowledge-section="offer">
        <div className="fs-library-head">
          <h2 id="fs-knowledge-offer-title" className="fs-library-title">
            Offer
          </h2>
          {offer.on_file ? (
            <Tag tone={offer.confirmed ? 'green' : 'amber'}>{offer.confirmed ? 'Confirmed' : 'Not confirmed yet'}</Tag>
          ) : null}
        </div>
        {offer.on_file ? (
          <div className="fs-library-block">
            <FactRows items={offerRows} />
          </div>
        ) : (
          <EmptyState
            title="No offer on file yet."
            description="Ask the agent to read your site or answer a few questions."
          />
        )}
      </section>

      <section
        className="fs-library-section"
        aria-labelledby="fs-knowledge-audiences-title"
        data-knowledge-section="audiences"
      >
        <div className="fs-library-head">
          <h2 id="fs-knowledge-audiences-title" className="fs-library-title">
            Audiences
          </h2>
        </div>
        <p className="fs-library-sub">Who your pages and ads speak to.</p>
        {audiences.length === 0 ? (
          <EmptyState
            title="No audiences on file yet."
            description="Ask the agent to add who your offer is for."
          />
        ) : (
          <ul className="fs-library-list">
            {audiences.map((item, index) => (
              <li key={`${item.label}-${index}`} className="fs-library-block">
                <h3 className="fs-library-block-title">{item.label}</h3>
                <p className="fs-library-fact-value">{item.value}</p>
                {item.note ? <p className="fs-library-note">{item.note}</p> : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="fs-library-section" aria-labelledby="fs-knowledge-brand-title" data-knowledge-section="brand">
        <div className="fs-library-head">
          <h2 id="fs-knowledge-brand-title" className="fs-library-title">
            Brand
          </h2>
        </div>
        <p className="fs-library-sub">Your colours and logo on file.</p>
        {hasBrand ? (
          <div className="fs-library-block">
            <dl className="fs-library-facts">
              {brand.colours.length > 0 ? (
                <>
                  <dt className="fs-library-fact-label">Colours</dt>
                  <dd className="fs-library-fact-value">
                    <span className="fs-library-chips">
                      {brand.colours.map((colour) => (
                        <Chip key={colour}>{colour}</Chip>
                      ))}
                    </span>
                  </dd>
                </>
              ) : null}
              {brand.logo ? (
                <>
                  <dt className="fs-library-fact-label">Logo</dt>
                  <dd className="fs-library-fact-value">{brand.logo}</dd>
                </>
              ) : null}
              {brand.voice ? (
                <>
                  <dt className="fs-library-fact-label">Voice</dt>
                  <dd className="fs-library-fact-value">{brand.voice}</dd>
                </>
              ) : null}
              {brand.descriptors.length > 0 ? (
                <>
                  <dt className="fs-library-fact-label">Words</dt>
                  <dd className="fs-library-fact-value">
                    <span className="fs-library-chips">
                      {brand.descriptors.map((word) => (
                        <Chip key={word}>{word}</Chip>
                      ))}
                    </span>
                  </dd>
                </>
              ) : null}
            </dl>
          </div>
        ) : (
          <EmptyState
            title="No brand details on file yet."
            description="Ask the agent to add your colours and logo."
          />
        )}
      </section>

      <section className="fs-library-section" aria-labelledby="fs-knowledge-files-title" data-knowledge-section="files">
        <div className="fs-library-head">
          <h2 id="fs-knowledge-files-title" className="fs-library-title">
            Files
          </h2>
          <div className="fs-library-actions">
            <input
              ref={inputRef}
              type="file"
              className="fs-library-input"
              aria-label="Choose a file to add"
              tabIndex={-1}
              onChange={(event) => void handleFile(event)}
            />
            <Button type="button" disabled={uploading} onClick={() => inputRef.current?.click()}>
              {ADD_FILE_LABEL}
            </Button>
          </div>
        </div>
        <p className="fs-library-note">{ADD_FILE_NOTE}</p>
        {notice ? (
          <p role="alert" className="fs-library-alert">
            {notice}
          </p>
        ) : null}
        {files.length === 0 ? (
          <EmptyState
            title="No files yet."
            description="Add a file the agent may read about your company."
          />
        ) : (
          <ul className="fs-library-list">
            {files.map((file) => {
              const asking = prompt.asking_file_id === file.file_id;
              const busy = prompt.busy_file_id !== null;
              const meta = fileMeta(file);
              return (
                <li key={file.file_id} className="fs-library-file-row" data-file-id={file.file_id}>
                  <div className="fs-library-file-main">
                    <p className="fs-library-file-name">{file.file_name}</p>
                    {meta ? <p className="fs-library-file-meta">{meta}</p> : null}
                  </div>
                  {asking ? (
                    <div
                      className="fs-library-confirm"
                      role="alertdialog"
                      aria-label={`${REMOVE_CONFIRM_QUESTION} ${file.file_name}`}
                    >
                      <p className="fs-library-confirm-text">
                        {REMOVE_CONFIRM_QUESTION} {file.file_name}
                      </p>
                      <div className="fs-library-actions">
                        <Button
                          type="button"
                          variant="primary"
                          autoFocus
                          disabled={busy}
                          onClick={() => void confirmRemove(file.file_id)}
                        >
                          Remove file
                        </Button>
                        <Button type="button" variant="ghost" disabled={busy} onClick={() => dispatch({ type: 'cancel' })}>
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="fs-library-actions">
                      <Button
                        type="button"
                        variant="ghost"
                        aria-label={`Remove ${file.file_name}`}
                        disabled={busy}
                        onClick={() => dispatch({ type: 'ask', file_id: file.file_id })}
                      >
                        Remove
                      </Button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
