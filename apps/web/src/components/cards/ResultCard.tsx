'use client';

import * as React from 'react';
import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { EmptyState, LoadingCard, Window, cx } from '../ui/primitives';
import {
  CARD_STATE_WORDS,
  GROUPING_WORDS,
  HISTORY_BY_WORDS,
  MEASURE_WORDS,
  VERSION_TAG_WORDS,
  audienceRowsFromPayload,
  blockKindWords,
  buildAudienceConfirmation,
  cardKindOf,
  cardNextActions,
  cardPictures,
  classifyCard,
  copyTextExact,
  dedupeLinks,
  formatTileValue,
  notBroughtWords,
  periodWords,
  quizHref,
  sendAudienceConfirmation,
  type AudienceRow,
  type AudienceSelection,
  type BlockMapPayload,
  type CardEventLike,
  type ClassifiedCard,
  type DesignPayload,
  type HistoryListPayload,
  type LinksPayload,
  type MapPayload,
  type PageCardDetail,
  type PictureCardPayload,
  type QuizStepsPayload,
  type SendMessageFn,
  type StoppedCardPayload,
  type TileData,
  type TileRequestPayload,
  type VersionsListPayload,
} from '../../lib/cards';
import { ApprovalCardView, type DecideApprovalFn } from './ApprovalCard';
import { PageCard } from './PageCard';
import { StoredPicture, type MediaSrcFor } from './StoredPicture';

// F77 — one result card inside a turn (S4). The card is built only from the
// stored event it is handed: each kind has loading, empty, stale, failed
// and finished states shown in words (F77-A2), a thing still being made is
// an outline card with its name, and an unknown kind is plain text
// (F77-A1). The question card's panel belongs to F78; a question event
// reaching this slot is drawn as its stored words only.

export type ResultCardProps = {
  event: CardEventLike | null;
  expected_kind?: string | null;
  detail?: PageCardDetail | null;
  open_now?: boolean;
  chat_id?: string | null;
  viewer_role?: string;
  media_src_for?: MediaSrcFor;
  on_send_message?: SendMessageFn;
  on_decide_approval?: DecideApprovalFn;
  on_card_action?: (action: string, label: string, event: CardEventLike) => void;
  on_ask_publish?: (pageRef: string) => void;
  confirmed_message?: string | null;
  now_ms?: number;
  stale_after_ms?: number;
};

function StateTag({ classified }: { classified: ClassifiedCard }) {
  const tone =
    classified.state === 'finished'
      ? 'fs-tag-green'
      : classified.state === 'stale'
        ? 'fs-tag-amber'
        : '';
  return <span className={cx('fs-tag', tone)}>{CARD_STATE_WORDS[classified.state]}</span>;
}

function Shell({
  classified,
  children,
}: {
  classified: ClassifiedCard;
  children: React.ReactNode;
}) {
  const heading = classified.title ?? classified.label ?? 'Card';
  return (
    <article
      data-card-kind={classified.kind}
      data-card-state={classified.state}
      className="fs-card flex flex-col gap-2"
      aria-label={heading}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-[13px] font-semibold">{heading}</h3>
        <StateTag classified={classified} />
      </div>
      {classified.state === 'stale' && classified.fresh_at ? (
        <p role="status" className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
          May be out of date. Last updated {classified.fresh_at}.
        </p>
      ) : null}
      {children}
    </article>
  );
}

function LoadingShell({ classified }: { classified: ClassifiedCard }) {
  return (
    <article
      data-card-kind={classified.kind}
      data-card-state="loading"
      className="flex flex-col gap-2 rounded-[12px] border border-dashed border-[color:var(--fs-line)] bg-[color:var(--fs-panel)] p-3"
      aria-label={`Loading: ${classified.name}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="m-0 text-[13px] font-semibold">{classified.name}</h3>
        <span className="fs-tag">{classified.building_word}</span>
        <span className="fs-tag">{CARD_STATE_WORDS.loading}</span>
      </div>
      <LoadingCard label="Loading" lines={2} />
    </article>
  );
}

function emptyWords(classified: ClassifiedCard): string {
  const payload = classified.payload;
  if (
    classified.kind === 'tile_data' &&
    payload !== null &&
    typeof payload === 'object' &&
    'no_data_reason' in payload &&
    typeof payload.no_data_reason === 'string'
  ) {
    return payload.no_data_reason;
  }
  const byKind: Record<string, string> = {
    picture: 'No picture yet.',
    design: 'No design picture yet.',
    tile_data: 'No numbers yet.',
    audience_plan: 'No audiences proposed yet.',
    page: 'No page yet.',
    quiz: 'No quiz yet.',
    approval: 'Nothing to decide yet.',
  };
  return byKind[classified.kind] ?? 'Nothing here yet.';
}

function PictureBody({
  payload,
  media_src_for,
}: {
  payload: PictureCardPayload;
  media_src_for?: MediaSrcFor;
}) {
  const [open, setOpen] = useState(false);
  const src = media_src_for ? media_src_for(payload.media_ref) : null;
  const caption = payload.caption.trim();
  const sizeWords = `${payload.width} × ${payload.height} · ${payload.bytes} bytes`;
  return (
    <div className="flex flex-col gap-1">
      <div className="group relative">
        {src ? (
          <img src={src} alt={caption || 'Picture'} className="w-full rounded-[8px]" />
        ) : (
          <StoredPicture
            label={caption || 'Picture'}
            picture_ref={payload.media_ref}
            media_src_for={media_src_for}
            box_className="flex min-h-[160px] items-center justify-center rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] px-3 text-center text-[13px] text-[color:var(--fs-ink-muted)]"
          />
        )}
        {caption ? (
          <p className="pointer-events-none absolute inset-x-0 bottom-0 m-0 rounded-b-[8px] bg-[color:var(--fs-panel)] px-2 py-1 text-[11px]">
            {caption}
          </p>
        ) : null}
        <div className="absolute right-1 top-1 flex gap-1 opacity-0 focus-within:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100">
          <button type="button" className="fs-btn" onClick={() => setOpen(true)}>
            Open larger
          </button>
          {src ? (
            <a href={src} download className="fs-btn">
              Download
            </a>
          ) : null}
        </div>
      </div>
      <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">{sizeWords}</p>
      {open ? (
        <Window title={caption || 'Picture'} open onClose={() => setOpen(false)}>
          <div className="flex flex-col gap-2">
            {src ? (
              <img src={src} alt={caption || 'Picture'} className="w-full rounded-[8px]" />
            ) : (
              <StoredPicture
                label={caption || 'Picture'}
                picture_ref={payload.media_ref}
                media_src_for={media_src_for}
                box_className="flex min-h-[200px] items-center justify-center rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] px-3 text-center text-[13px] text-[color:var(--fs-ink-muted)]"
              />
            )}
            {caption ? <p className="m-0">{caption}</p> : null}
            <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">{sizeWords}</p>
          </div>
        </Window>
      ) : null}
    </div>
  );
}

function StoppedBody({ payload }: { payload: StoppedCardPayload }) {
  const sections: Array<[string, string[]]> = [
    ['Stopped', payload.stopped],
    ['Finished', payload.finished],
    ['Could not be stopped', payload.could_not_stop],
  ];
  return (
    <div className="flex flex-col gap-2">
      {sections.map(([heading, lines]) => (
        <div key={heading}>
          <h4 className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em] text-[color:var(--fs-ink-muted)]">
            {heading}
          </h4>
          {lines.length > 0 ? (
            <ul className="m-0 mt-1 list-disc pl-4">
              {lines.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          ) : (
            <p className="m-0 mt-1 text-[color:var(--fs-ink-muted)]">None</p>
          )}
        </div>
      ))}
    </div>
  );
}

function BlockMapBody({ payload }: { payload: BlockMapPayload }) {
  return (
    <div className="flex flex-col gap-1">
      <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
        {payload.page} · Revision {payload.revision}
      </p>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {payload.blocks.map((block) => (
          <li key={block.block_id} className="flex flex-wrap gap-1 text-[11px]">
            <span className="fs-tag">{blockKindWords(block.kind)}</span>
            <span>{block.block_id}</span>
            <span className="text-[color:var(--fs-ink-muted)]">
              {block.start} to {block.end}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function HistoryBody({ payload }: { payload: HistoryListPayload }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {payload.entries.map((entry) => (
        <li key={entry.revision} className="text-[13px]">
          <span className="font-semibold">{entry.description}</span>{' '}
          <span className="text-[11px] text-[color:var(--fs-ink-muted)]">
            Revision {entry.revision} · {HISTORY_BY_WORDS[entry.by] ?? entry.by} · {entry.at}
          </span>
        </li>
      ))}
    </ul>
  );
}

function VersionsBody({ payload }: { payload: VersionsListPayload }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {payload.versions.map((version) => (
        <li key={version.version_id} className="flex flex-wrap items-center gap-1 text-[13px]">
          <span className="font-semibold">{version.version_name}</span>
          <span className={cx('fs-tag', version.tag !== 'original' && 'fs-tag-amber')}>
            {VERSION_TAG_WORDS[version.tag] ?? version.tag}
          </span>
          <span className="text-[11px] text-[color:var(--fs-ink-muted)]">Revision {version.revision}</span>
          <span className="text-[11px] text-[color:var(--fs-ink-muted)]">{version.live ? 'Live now' : 'Not live'}</span>
        </li>
      ))}
    </ul>
  );
}

function MapBody({ payload, media_src_for }: { payload: MapPayload; media_src_for?: MediaSrcFor }) {
  const nameById = new Map(payload.boxes.map((box) => [box.box_id, box.box_name]));
  return (
    <div className="flex flex-col gap-2">
      <ol className="m-0 flex list-none flex-col gap-1 p-0">
        {payload.boxes.map((box) => (
          <li key={box.box_id} className="flex flex-wrap items-center gap-2 text-[13px]">
            <span className="fs-tag">{box.box_number}</span>
            <span className="font-semibold">{box.box_name}</span>
            <span className="text-[11px] text-[color:var(--fs-ink-muted)]">{box.state}</span>
            {box.picture_ref ? (
              <StoredPicture label={`${box.box_name} picture`} picture_ref={box.picture_ref} media_src_for={media_src_for} img_className="h-8 w-8 rounded-[8px] object-cover" />
            ) : (
              <span className="text-[11px] text-[color:var(--fs-ink-muted)]">No picture</span>
            )}
          </li>
        ))}
      </ol>
      {payload.connections.length > 0 ? (
        <ul className="m-0 list-disc pl-4 text-[11px] text-[color:var(--fs-ink-muted)]">
          {payload.connections.map((connection, index) => (
            <li key={index}>
              {nameById.get(connection.from_box_id) ?? connection.from_box_id} to{' '}
              {nameById.get(connection.to_box_id) ?? connection.to_box_id}: {connection.label}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function LinksBody({ payload }: { payload: LinksPayload }) {
  const [copied, setCopied] = useState<Record<string, 'copied' | 'failed'>>({});
  const lines = dedupeLinks(payload.lines);

  async function copyLine(adSetId: string, link: string) {
    const ok = await copyTextExact(link);
    setCopied((current) => ({ ...current, [adSetId]: ok ? 'copied' : 'failed' }));
  }

  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0">
      {lines.map((line) => (
        <li key={line.ad_set_id} data-ad-set-id={line.ad_set_id} className="flex flex-wrap items-center gap-2 text-[13px]">
          <span className="font-semibold">{line.audience_tag}</span>
          <span className="min-w-0 flex-1 break-all text-[11px] text-[color:var(--fs-ink-muted)]">{line.link}</span>
          <button
            type="button"
            className="fs-btn"
            aria-label={`Copy link for ${line.audience_tag}`}
            onClick={() => void copyLine(line.ad_set_id, line.link)}
          >
            {copied[line.ad_set_id] === 'copied' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            {copied[line.ad_set_id] === 'copied' ? 'Copied' : 'Copy'}
          </button>
          {copied[line.ad_set_id] === 'failed' ? (
            <span role="status" className="basis-full text-[11px] text-[color:var(--fs-danger)]">
              Copy did not work. The full link is shown above.
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function NumbersBody({ payload }: { payload: TileData }) {
  return (
    <div className="flex flex-col gap-1">
      <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
        {MEASURE_WORDS[payload.request.measure] ?? payload.request.measure} ·{' '}
        {GROUPING_WORDS[payload.request.grouping] ?? payload.request.grouping} · {periodWords(payload.request.period)}
        {payload.partial ? ' · Partial' : ''}
      </p>
      <table className="w-full border-collapse text-[13px]">
        <thead>
          <tr>
            <th scope="col" className="border-b border-[color:var(--fs-line)] px-1 py-1 text-left">
              Counted by
            </th>
            <th scope="col" className="border-b border-[color:var(--fs-line)] px-1 py-1 text-left">
              Value
            </th>
            <th scope="col" className="border-b border-[color:var(--fs-line)] px-1 py-1 text-left">
              Before
            </th>
          </tr>
        </thead>
        <tbody>
          {payload.rows.map((row) => (
            <tr key={row.row_key}>
              <td className="border-b border-[color:var(--fs-line)] px-1 py-1">{row.row_label}</td>
              <td className="border-b border-[color:var(--fs-line)] px-1 py-1 font-semibold">
                {formatTileValue(row.value)}
              </td>
              <td className="border-b border-[color:var(--fs-line)] px-1 py-1 text-[color:var(--fs-ink-muted)]">
                {row.comparison === null ? 'No comparison' : formatTileValue(row.comparison)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">Source: {payload.source}</p>
      <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
        Last reconciliation: {payload.last_reconciled_at ?? 'no time stored'}
      </p>
      {payload.no_data_reason ? <p className="m-0 text-[11px]">{payload.no_data_reason}</p> : null}
    </div>
  );
}

function filterWords(filters: TileRequestPayload['filters']): string {
  const parts: string[] = [];
  parts.push(filters.campaign_id ? `Campaign ${filters.campaign_id}` : 'All campaigns');
  parts.push(filters.source ? `Source ${filters.source}` : 'Any source');
  parts.push(filters.ad_network ? `Ad network ${filters.ad_network}` : 'Any ad network');
  return parts.join(' · ');
}

function TileRequestBody({ payload }: { payload: TileRequestPayload }) {
  const rows: Array<[string, string]> = [
    ['Title', payload.title],
    ['Measure', MEASURE_WORDS[payload.measure] ?? payload.measure],
    ['Grouping', GROUPING_WORDS[payload.grouping] ?? payload.grouping],
    ['Period', periodWords(payload.period)],
    ['Filters', filterWords(payload.filters)],
  ];
  return (
    <dl className="m-0 flex flex-col gap-1 text-[13px]">
      {rows.map(([term, value]) => (
        <div key={term} className="flex gap-2">
          <dt className="shrink-0 text-[11px] text-[color:var(--fs-ink-muted)]">{term}:</dt>
          <dd className="m-0">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function QuizStepsBody({
  payload,
  media_src_for,
}: {
  payload: QuizStepsPayload;
  media_src_for?: MediaSrcFor;
}) {
  return (
    <div className="flex flex-col gap-1">
      <p className="m-0 flex flex-wrap items-center gap-2 text-[13px]">
        <span className="font-semibold">{payload.frame.frame_name}</span>
        {payload.frame.preview_picture_ref ? (
          <StoredPicture label="Frame picture" picture_ref={payload.frame.preview_picture_ref} media_src_for={media_src_for} img_className="h-8 w-8 rounded-[8px] object-cover" />
        ) : (
          <span className="text-[11px] text-[color:var(--fs-ink-muted)]">No picture</span>
        )}
      </p>
      <ol className="m-0 flex list-none flex-col gap-1 p-0">
        {payload.steps.map((step) => (
          <li key={step.step_id} className="flex flex-wrap items-center gap-2 text-[13px]">
            <span className="fs-tag">{step.step_number}</span>
            <span>{step.step_name}</span>
            {step.preview_picture_ref ? (
              <StoredPicture label={`${step.step_name} picture`} picture_ref={step.preview_picture_ref} media_src_for={media_src_for} img_className="h-8 w-8 rounded-[8px] object-cover" />
            ) : (
              <span className="text-[11px] text-[color:var(--fs-ink-muted)]">No picture</span>
            )}
          </li>
        ))}
      </ol>
      <p className="m-0">
        <a href={quizHref(payload.quiz_id)} className="fs-btn">
          Open quiz
        </a>
      </p>
    </div>
  );
}

function DesignBody({ payload, media_src_for }: { payload: DesignPayload; media_src_for?: MediaSrcFor }) {
  return (
    <div className="flex flex-col gap-2">
      <StoredPicture
        label="Design picture"
        picture_ref={payload.picture_ref}
        media_src_for={media_src_for}
        img_className="w-full rounded-[8px]"
        box_className="flex min-h-[120px] items-center justify-center rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] px-3 text-center text-[13px] text-[color:var(--fs-ink-muted)]"
      />
      <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
        {payload.width} × {payload.height}
      </p>
      <div>
        <h4 className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em] text-[color:var(--fs-ink-muted)]">
          Not brought in
        </h4>
        <ul className="m-0 mt-1 list-disc pl-4 text-[13px]">
          {notBroughtWords(payload.not_brought).map((words, index) => (
            <li key={index}>{words}</li>
          ))}
        </ul>
      </div>
      {payload.text_layers.length > 0 ? (
        <div>
          <h4 className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em] text-[color:var(--fs-ink-muted)]">
            Words in reading order
          </h4>
          <ul className="m-0 mt-1 flex list-none flex-col gap-0.5 p-0 text-[13px]">
            {payload.text_layers.map((layer, index) => (
              <li key={index}>
                {layer.text}{' '}
                <span className="text-[11px] text-[color:var(--fs-ink-muted)]">
                  font size {layer.font_size} · weight {layer.font_weight}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {payload.colours.length > 0 ? (
        <div>
          <h4 className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em] text-[color:var(--fs-ink-muted)]">
            Colours
          </h4>
          <ul className="m-0 mt-1 flex list-none flex-wrap gap-2 p-0 text-[11px]">
            {payload.colours.map((colour, index) => (
              <li key={index} className="inline-flex items-center gap-1">
                <span aria-hidden="true" className="inline-block h-3 w-3 rounded-[4px] border border-[color:var(--fs-line)]" style={{ backgroundColor: colour }} />
                {colour}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {payload.font_families.length > 0 ? (
        <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
          Fonts (names only): {payload.font_families.join(', ')}
        </p>
      ) : null}
      {payload.picture_refs.length > 0 ? (
        <p className="m-0 break-all text-[11px] text-[color:var(--fs-ink-muted)]">
          Pictures brought in: {payload.picture_refs.join(', ')}
        </p>
      ) : null}
    </div>
  );
}

const VIEW_WORDS: Record<string, string> = {
  phone: 'Phone picture',
  desktop: 'Desktop picture',
  creative: 'Ad picture',
  form: 'Form picture',
};

function PhaseOneBody({
  event,
  payload,
  kind,
  media_src_for,
  on_card_action,
}: {
  event: CardEventLike;
  payload: unknown;
  kind: string;
  media_src_for?: MediaSrcFor;
  on_card_action?: ResultCardProps['on_card_action'];
}) {
  const content = (payload ?? {}) as { text?: string; lines?: string[] };
  const pictures = cardPictures(event);
  const actions = kind === 'question' ? [] : cardNextActions(event);
  return (
    <div className="flex flex-col gap-2">
      {content.text ? <p className="m-0 whitespace-pre-wrap">{content.text}</p> : null}
      {content.lines && content.lines.length > 0 ? (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {content.lines.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      ) : null}
      {pictures.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {pictures.map((picture, index) => (
            <StoredPicture
              key={index}
              label={VIEW_WORDS[picture.view] ?? `${picture.view} picture`}
              picture_ref={picture.file}
              media_src_for={media_src_for}
              img_className="w-full max-w-[320px] rounded-[8px]"
            />
          ))}
        </div>
      ) : null}
      {actions.length > 0 ? (
        on_card_action ? (
          <div className="flex flex-wrap gap-1">
            {actions.map((action, index) => (
              <button
                key={index}
                type="button"
                className="fs-btn"
                onClick={() => on_card_action(action.action, action.label, event)}
              >
                {action.label}
              </button>
            ))}
          </div>
        ) : (
          <ul className="m-0 list-disc pl-4 text-[11px] text-[color:var(--fs-ink-muted)]">
            {actions.map((action, index) => (
              <li key={index}>{action.label}</li>
            ))}
          </ul>
        )
      ) : null}
    </div>
  );
}

function AudienceBody({
  event,
  rows,
  chat_id,
  on_send_message,
  confirmed_message,
}: {
  event: CardEventLike;
  rows: AudienceRow[];
  chat_id?: string | null;
  on_send_message?: SendMessageFn;
  confirmed_message?: string | null;
}) {
  const [selections, setSelections] = useState<Record<number, AudienceSelection>>({});
  const [confirmed, setConfirmed] = useState<string | null>(confirmed_message ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const eventId = event.event_id ?? 'unknown';
  let confirmation: ReturnType<typeof buildAudienceConfirmation> = null;
  try {
    confirmation = buildAudienceConfirmation(eventId, rows, selections);
  } catch {
    confirmation = null;
  }

  function choose(index: number, choice: AudienceSelection['choice'], changedName?: string) {
    setSelections((current) => ({
      ...current,
      [index]: changedName !== undefined ? { choice, changed_name: changedName } : { choice },
    }));
  }

  async function confirm() {
    if (!on_send_message || !chat_id || !confirmation) return;
    setBusy(true);
    setError('');
    try {
      const sent = await sendAudienceConfirmation(on_send_message, chat_id, eventId, rows, selections);
      if (sent) setConfirmed(sent.text);
    } catch (confirmError) {
      setError(confirmError instanceof Error && confirmError.message ? confirmError.message : 'The confirmation could not be sent.');
    } finally {
      setBusy(false);
    }
  }

  if (confirmed) {
    return (
      <div className="flex flex-col gap-1">
        <p role="status" className="m-0 font-semibold">
          Confirmed — sent as one message:
        </p>
        <p className="m-0 whitespace-pre-wrap rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] p-2 text-[13px]">
          {confirmed}
        </p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="overflow-x-auto touch-pan-x">
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th scope="col" className="border-b border-[color:var(--fs-line)] px-1 py-1 text-left">
                Audience
              </th>
              <th scope="col" className="border-b border-[color:var(--fs-line)] px-1 py-1 text-left">
                Why
              </th>
              <th scope="col" className="border-b border-[color:var(--fs-line)] px-1 py-1 text-left">
                Your choice
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              const selection = selections[index];
              return (
                <tr key={index}>
                  <td className="border-b border-[color:var(--fs-line)] px-1 py-1 align-top">
                    <span className="font-semibold">{row.name}</span>{' '}
                    {row.tag ? <span className="fs-tag">{row.tag}</span> : null}
                  </td>
                  <td className="border-b border-[color:var(--fs-line)] px-1 py-1 align-top text-[color:var(--fs-ink-muted)]">
                    {row.reason}
                  </td>
                  <td className="border-b border-[color:var(--fs-line)] px-1 py-1 align-top">
                    <div className="flex flex-wrap gap-1" role="group" aria-label={`Choice for ${row.name}`}>
                      {(['keep', 'change', 'drop'] as const).map((choice) => (
                        <button
                          key={choice}
                          type="button"
                          className={cx('fs-btn', selection?.choice === choice && 'fs-btn-primary')}
                          aria-pressed={selection?.choice === choice}
                          aria-label={`${choice === 'keep' ? 'Keep' : choice === 'change' ? 'Change' : 'Drop'} ${row.name}`}
                          onClick={() => choose(index, choice, choice === 'change' ? selection?.changed_name ?? '' : undefined)}
                        >
                          {choice === 'keep' ? 'Keep' : choice === 'change' ? 'Change' : 'Drop'}
                        </button>
                      ))}
                    </div>
                    {selection?.choice === 'change' ? (
                      <label className="mt-1 block text-[11px] text-[color:var(--fs-ink-muted)]">
                        New name for {row.name}
                        <input
                          type="text"
                          value={selection.changed_name ?? ''}
                          aria-label={`New name for ${row.name}`}
                          className="mt-0.5 h-8 w-full rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] px-2 text-[13px] text-[color:var(--fs-ink)]"
                          onChange={(changeEvent) => choose(index, 'change', changeEvent.target.value)}
                        />
                      </label>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
        Nothing is planned or built until you confirm. Confirming sends one message to the agent.
      </p>
      {error ? (
        <p role="alert" className="m-0 text-[11px] text-[color:var(--fs-danger)]">
          {error}
        </p>
      ) : null}
      <div>
        <button
          type="button"
          className="fs-btn fs-btn-primary"
          disabled={confirmation === null || busy || !on_send_message || !chat_id}
          onClick={() => void confirm()}
        >
          Confirm audience set
        </button>
      </div>
    </div>
  );
}

function FinishedBody(props: ResultCardProps & { classified: ClassifiedCard }) {
  const { classified, event } = props;
  const payload = classified.payload;
  switch (classified.kind) {
    case 'picture':
      return <PictureBody payload={payload as PictureCardPayload} media_src_for={props.media_src_for} />;
    case 'stopped':
      return <StoppedBody payload={payload as StoppedCardPayload} />;
    case 'block_map':
      return <BlockMapBody payload={payload as BlockMapPayload} />;
    case 'history_list':
      return <HistoryBody payload={payload as HistoryListPayload} />;
    case 'versions_list':
      return <VersionsBody payload={payload as VersionsListPayload} />;
    case 'map':
      return <MapBody payload={payload as MapPayload} media_src_for={props.media_src_for} />;
    case 'links':
      return <LinksBody payload={payload as LinksPayload} />;
    case 'tile_data':
      return <NumbersBody payload={payload as TileData} />;
    case 'tile_request':
      return <TileRequestBody payload={payload as TileRequestPayload} />;
    case 'quiz_steps':
      return <QuizStepsBody payload={payload as QuizStepsPayload} media_src_for={props.media_src_for} />;
    case 'design':
      return <DesignBody payload={payload as DesignPayload} media_src_for={props.media_src_for} />;
    case 'audience_plan': {
      const rows = audienceRowsFromPayload(payload);
      if (!rows) return <p className="m-0 whitespace-pre-wrap">{classified.plain_text}</p>;
      return (
        <AudienceBody
          event={event as CardEventLike}
          rows={rows}
          chat_id={props.chat_id}
          on_send_message={props.on_send_message}
          confirmed_message={props.confirmed_message}
        />
      );
    }
    case 'ad':
    case 'report':
    case 'question':
      return (
        <PhaseOneBody
          event={event as CardEventLike}
          payload={payload}
          kind={classified.kind}
          media_src_for={props.media_src_for}
          on_card_action={props.on_card_action}
        />
      );
    default:
      return <p className="m-0 whitespace-pre-wrap">{classified.plain_text}</p>;
  }
}

export function ResultCard(props: ResultCardProps) {
  const classified = classifyCard(props.event, {
    expected_kind: props.expected_kind ?? null,
    now_ms: props.now_ms,
    stale_after_ms: props.stale_after_ms,
  });
  const kind = classified.kind;

  if (classified.state === 'loading') {
    return <LoadingShell classified={classified} />;
  }

  if (classified.state === 'empty') {
    return (
      <Shell classified={classified}>
        <EmptyState title={CARD_STATE_WORDS.empty} description={emptyWords(classified)} />
      </Shell>
    );
  }

  if (classified.state === 'failed') {
    return (
      <Shell classified={classified}>
        {classified.plain_text ? <p className="m-0 whitespace-pre-wrap">{classified.plain_text}</p> : null}
        <p role="alert" className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
          This card could not be read.
        </p>
      </Shell>
    );
  }

  if (kind === 'page' || kind === 'quiz') {
    return (
      <>
        {classified.state === 'stale' && classified.fresh_at ? (
          <p role="status" className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
            May be out of date. Last updated {classified.fresh_at}.
          </p>
        ) : null}
        <PageCard
          event={props.event as CardEventLike}
          detail={props.detail ?? null}
          open_now={props.open_now ?? false}
          media_src_for={props.media_src_for}
          on_ask_publish={props.on_ask_publish}
        />
      </>
    );
  }

  if (kind === 'approval') {
    return (
      <ApprovalCardView
        approval={props.event?.approval ?? classified.payload}
        viewer_role={props.viewer_role ?? 'signed_out'}
        on_decide={props.on_decide_approval}
        media_src_for={props.media_src_for}
      />
    );
  }

  if (classified.label === null) {
    return (
      <Shell classified={classified}>
        <p className="m-0 whitespace-pre-wrap">{classified.plain_text}</p>
      </Shell>
    );
  }

  return (
    <Shell classified={classified}>
      <FinishedBody {...props} classified={classified} />
    </Shell>
  );
}

export { cardKindOf };
