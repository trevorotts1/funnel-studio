import * as React from 'react';
import { BLOCK_KIND_LABELS } from '../../lib/contract/blocks';
import {
  GROUPING_WORDS,
  HISTORY_BY_WORDS,
  MEASURE_WORDS,
  VERSION_TAG_WORDS,
  fileHrefOr,
  notBroughtWords,
  periodWords,
  timeWords,
  type BlockMapPayload,
  type DesignPayload,
  type FileHref,
  type HistoryListPayload,
  type MapPayload,
  type QuizStepsPayload,
  type ReportCardPayload,
  type StoppedPayload,
  type TableCardPayload,
  type TileRequestPayload,
  type VersionsListPayload,
} from '../../lib/cards';
import { markReportRead } from '../../lib/setup';

// S4 — the remaining result cards, each built only from its stored payload.

export function StoppedBody({ payload }: { payload: StoppedPayload }) {
  const groups: Array<{ title: string; items: string[] }> = [
    { title: 'Stopped', items: payload.stopped },
    { title: 'Already finished', items: payload.finished },
    { title: 'Could not be stopped', items: payload.could_not_stop },
  ];
  return (
    <div className="flex flex-col gap-1.5" data-stopped-card="true">
      {groups.map((group) => (
        <div key={group.title} className="flex flex-col gap-0.5">
          <p className="m-0 text-[11px] font-semibold uppercase tracking-[0.08em] text-[color:var(--fs-ink-muted)]">
            {group.title}
          </p>
          {group.items.length === 0 ? (
            <p className="m-0 text-[13px] text-[color:var(--fs-ink-muted)]">None</p>
          ) : (
            <ul className="m-0 list-disc pl-4 text-[13px] text-[color:var(--fs-ink)]">
              {group.items.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}

export function DesignBody({ payload, fileHref }: { payload: DesignPayload; fileHref?: FileHref }) {
  const hrefFor = fileHrefOr(fileHref);
  const notBrought = notBroughtWords(payload.not_brought);
  return (
    <div className="flex flex-col gap-2" data-design-card="true">
      <img
        src={hrefFor(payload.picture_ref)}
        alt={`Imported design frame ${payload.frame_id}`}
        data-picture-ref={payload.picture_ref}
        className="block max-h-[200px] w-full rounded-[4px] border border-[color:var(--fs-line)] object-contain"
      />
      <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
        Frame {payload.frame_id}, {payload.width} by {payload.height} pixels
      </p>
      <div className="flex flex-col gap-1">
        <p className="m-0 text-[11px] font-semibold uppercase tracking-[0.08em] text-[color:var(--fs-ink-muted)]">
          Brought in
        </p>
        <ul className="m-0 list-disc pl-4 text-[13px] text-[color:var(--fs-ink)]">
          {payload.text_layers.map((layer, index) => (
            <li key={index}>
              {layer.text} ({layer.font_size} pixels, weight {layer.font_weight})
            </li>
          ))}
          <li>Colours: {payload.colours.join(', ')}</li>
          <li>Fonts: {payload.font_families.join(', ') || 'None stored'}</li>
          <li>Pictures: {payload.picture_refs.join(', ') || 'None stored'}</li>
        </ul>
      </div>
      <div className="flex flex-col gap-1">
        <p className="m-0 text-[11px] font-semibold uppercase tracking-[0.08em] text-[color:var(--fs-ink-muted)]">
          Not brought in
        </p>
        {notBrought.length === 0 ? (
          <p className="m-0 text-[13px] text-[color:var(--fs-ink-muted)]">Nothing listed</p>
        ) : (
          <ul className="m-0 list-disc pl-4 text-[13px] text-[color:var(--fs-ink)]" data-not-brought="true">
            {notBrought.map((item, index) => (
              <li key={index}>{item}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export function BlockMapBody({ payload }: { payload: BlockMapPayload }) {
  return (
    <div className="flex flex-col gap-1" data-block-map-card="true">
      <p className="m-0 text-[13px] font-semibold text-[color:var(--fs-ink)]">
        Page {payload.page}, revision {payload.revision}
      </p>
      <ol className="m-0 flex list-decimal flex-col gap-0.5 pl-5 text-[13px] text-[color:var(--fs-ink)]">
        {payload.blocks.map((block) => (
          <li key={block.block_id} data-block-id={block.block_id}>
            {BLOCK_KIND_LABELS[block.kind]}: {block.block_id} ({block.start} to {block.end})
          </li>
        ))}
      </ol>
    </div>
  );
}

export function HistoryBody({ payload }: { payload: HistoryListPayload }) {
  return (
    <div className="flex flex-col gap-1" data-history-card="true">
      <p className="m-0 text-[13px] font-semibold text-[color:var(--fs-ink)]">Page {payload.page}</p>
      <ol className="m-0 flex list-none flex-col gap-1 p-0 text-[13px] text-[color:var(--fs-ink)]">
        {payload.entries.map((entry) => (
          <li key={entry.revision} data-revision={entry.revision}>
            <span className="font-semibold">Revision {entry.revision}</span>
            {' — '}
            {HISTORY_BY_WORDS[entry.by] ?? entry.by}, {timeWords(entry.at)}: {entry.description}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function VersionsBody({ payload }: { payload: VersionsListPayload }) {
  return (
    <div className="flex flex-col gap-1" data-versions-card="true">
      <p className="m-0 text-[13px] font-semibold text-[color:var(--fs-ink)]">Page {payload.page}</p>
      <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px] text-[color:var(--fs-ink)]">
        {payload.versions.map((version) => (
          <li key={version.version_id} className="flex flex-wrap items-center gap-1">
            <span className="font-semibold">{version.version_name}</span>
            <span className="fs-tag">{VERSION_TAG_WORDS[version.tag] ?? version.tag}</span>
            {version.live ? <span className="fs-tag fs-tag-green">Live</span> : null}
            <span className="text-[11px] text-[color:var(--fs-ink-muted)]">revision {version.revision}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function MapBody({ payload, fileHref }: { payload: MapPayload; fileHref?: FileHref }) {
  const hrefFor = fileHrefOr(fileHref);
  const boxes = new Map(payload.boxes.map((box) => [box.box_id, box]));
  return (
    <div className="flex flex-col gap-2" data-map-card="true">
      <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
        {payload.target.target_kind}: {payload.target.target_id}
      </p>
      <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
        {payload.boxes.map((box) => (
          <li key={box.box_id} className="flex items-center gap-2" data-box-id={box.box_id}>
            {box.picture_ref ? (
              <img
                src={hrefFor(box.picture_ref)}
                alt={`${box.box_name} picture`}
                data-picture-ref={box.picture_ref}
                className="block h-10 w-10 shrink-0 rounded-[4px] border border-[color:var(--fs-line)] object-cover"
              />
            ) : (
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[4px] border border-[color:var(--fs-line)] text-center text-[10px] text-[color:var(--fs-ink-muted)]">
                No picture stored
              </span>
            )}
            <span className="text-[13px] text-[color:var(--fs-ink)]">
              {box.box_number}. {box.box_name}
            </span>
            <span className="fs-tag">{box.state}</span>
          </li>
        ))}
      </ol>
      {payload.connections.length > 0 ? (
        <ul className="m-0 list-disc pl-4 text-[11px] text-[color:var(--fs-ink-muted)]" data-map-connections="true">
          {payload.connections.map((connection, index) => {
            const from = boxes.get(connection.from_box_id);
            const to = boxes.get(connection.to_box_id);
            const fromWords = from ? `${from.box_number}. ${from.box_name}` : connection.from_box_id;
            const toWords = to ? `${to.box_number}. ${to.box_name}` : connection.to_box_id;
            return (
              <li key={index}>
                {fromWords} to {toWords}: {connection.label}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

export function TileRequestBody({ payload }: { payload: TileRequestPayload }) {
  const measure = MEASURE_WORDS[payload.measure] ?? payload.measure;
  const grouping = GROUPING_WORDS[payload.grouping] ?? payload.grouping;
  const filters = payload.filters;
  const filterLines: string[] = [];
  if (filters.campaign_id !== null) filterLines.push(`campaign ${filters.campaign_id}`);
  if (filters.source !== null) filterLines.push(`source ${filters.source}`);
  if (filters.ad_network !== null) filterLines.push(`ad network ${filters.ad_network}`);
  return (
    <div className="flex flex-col gap-1" data-tile-request-card="true">
      <p className="m-0 text-[13px] font-semibold text-[color:var(--fs-ink)]">{payload.title}</p>
      <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">
        {measure} by {grouping}, {periodWords(payload.period)}
      </p>
      {filterLines.length > 0 ? (
        <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">Filters: {filterLines.join('; ')}</p>
      ) : null}
    </div>
  );
}

export function QuizStepsBody({ payload, fileHref }: { payload: QuizStepsPayload; fileHref?: FileHref }) {
  const hrefFor = fileHrefOr(fileHref);
  return (
    <div className="flex flex-col gap-2" data-quiz-steps-card="true">
      <p className="m-0 text-[13px] font-semibold text-[color:var(--fs-ink)]">
        {payload.quiz_id}, revision {payload.revision}
      </p>
      <div className="flex items-center gap-2">
        {payload.frame.preview_picture_ref ? (
          <img
            src={hrefFor(payload.frame.preview_picture_ref)}
            alt={`${payload.frame.frame_name} preview`}
            data-picture-ref={payload.frame.preview_picture_ref}
            className="block h-10 w-10 rounded-[4px] border border-[color:var(--fs-line)] object-cover"
          />
        ) : (
          <span className="text-[11px] text-[color:var(--fs-ink-muted)]">No picture stored.</span>
        )}
        <span className="text-[13px] text-[color:var(--fs-ink)]">{payload.frame.frame_name}</span>
      </div>
      <ol className="m-0 flex list-decimal flex-col gap-1 pl-5">
        {payload.steps.map((step) => (
          <li key={step.step_id} className="text-[13px] text-[color:var(--fs-ink)]" data-step-id={step.step_id}>
            <span className="flex flex-wrap items-center gap-2">
              {step.preview_picture_ref ? (
                <img
                  src={hrefFor(step.preview_picture_ref)}
                  alt={`${step.step_name} preview`}
                  data-picture-ref={step.preview_picture_ref}
                  className="block h-8 w-8 rounded-[4px] border border-[color:var(--fs-line)] object-cover"
                />
              ) : (
                <span className="text-[11px] text-[color:var(--fs-ink-muted)]">No picture stored.</span>
              )}
              <span>{step.step_name}</span>
              <span className="text-[11px] text-[color:var(--fs-ink-muted)]">
                {step.block_map.blocks.length} blocks
              </span>
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function TableBody({ payload }: { payload: TableCardPayload }) {
  return (
    <div className="overflow-x-auto" data-table-card="true">
      <table className="w-full border-collapse text-left text-[13px]">
        {payload.caption ? <caption className="text-left text-[13px] font-semibold text-[color:var(--fs-ink)]">{payload.caption}</caption> : null}
        <thead>
          <tr>
            {payload.columns.map((column, index) => (
              <th
                key={index}
                scope="col"
                className="border-b border-[color:var(--fs-line)] py-1 pr-2 text-[11px] text-[color:var(--fs-ink-muted)]"
              >
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {payload.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, cellIndex) => (
                <td key={cellIndex} className="border-b border-[color:var(--fs-line)] py-1 pr-2 text-[color:var(--fs-ink)]">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ReportBody({ payload }: { payload: ReportCardPayload }) {
  React.useEffect(markReportRead, []);
  return (
    <div className="flex flex-col gap-1" data-report-card="true">
      <p className="m-0 text-[13px] font-semibold text-[color:var(--fs-ink)]">{payload.title}</p>
      {payload.summary ? (
        <p className="m-0 text-[13px] text-[color:var(--fs-ink)]">{payload.summary}</p>
      ) : null}
      {payload.lines && payload.lines.length > 0 ? (
        <ul className="m-0 list-disc pl-4 text-[13px] text-[color:var(--fs-ink)]">
          {payload.lines.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
