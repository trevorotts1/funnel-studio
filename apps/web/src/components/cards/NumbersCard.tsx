import * as React from 'react';
import type { TileData } from '../../lib/contract/tiles';
import {
  GROUPING_WORDS,
  MEASURE_WORDS,
  formatTileValue,
  periodWords,
  timeWords,
} from '../../lib/cards';

// S4 — the numbers card (F71's tile data): visitors, sign-ups and the rate by
// audience and by page version, and the top sources, each with its count, its
// source and the time of last reconciliation, or "not counted" where the
// engine says so. Stored values only: nothing is computed, rounded or
// shortened here.

export type NumbersBodyProps = {
  payload: TileData;
};

export function NumbersBody({ payload }: NumbersBodyProps) {
  const measure = MEASURE_WORDS[payload.request.measure] ?? payload.request.measure;
  const grouping = GROUPING_WORDS[payload.request.grouping] ?? payload.request.grouping;
  const period = periodWords(payload.request.period);
  const filters = payload.request.filters;
  const filterLines: string[] = [];
  if (filters.campaign_id !== null) filterLines.push(`campaign ${filters.campaign_id}`);
  if (filters.source !== null) filterLines.push(`source ${filters.source}`);
  if (filters.ad_network !== null) filterLines.push(`ad network ${filters.ad_network}`);
  const hasComparison = payload.comparison_period !== null;

  return (
    <div className="flex flex-col gap-2" data-numbers-card="true">
      <p className="m-0 text-[13px] font-semibold text-[color:var(--fs-ink)]">
        {measure} by {grouping}, {period}
      </p>
      {filterLines.length > 0 ? (
        <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">Filters: {filterLines.join('; ')}</p>
      ) : null}

      {payload.rows.length === 0 ? (
        <p className="m-0 text-[13px] text-[color:var(--fs-ink)]" data-no-data="true">
          No data{payload.no_data_reason ? `: ${payload.no_data_reason}` : '.'}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[13px]">
            <caption className="sr-only">
              {measure} by {grouping}, {period}
            </caption>
            <thead>
              <tr>
                <th scope="col" className="border-b border-[color:var(--fs-line)] py-1 pr-2 text-[11px] text-[color:var(--fs-ink-muted)]">
                  {grouping}
                </th>
                <th scope="col" className="border-b border-[color:var(--fs-line)] py-1 pr-2 text-[11px] text-[color:var(--fs-ink-muted)]">
                  {measure}
                </th>
                {hasComparison ? (
                  <th scope="col" className="border-b border-[color:var(--fs-line)] py-1 text-[11px] text-[color:var(--fs-ink-muted)]">
                    Before ({payload.comparison_period ? periodWords(payload.comparison_period) : ''})
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {payload.rows.map((row) => (
                <tr key={row.row_key} data-tile-row={row.row_key}>
                  <td className="border-b border-[color:var(--fs-line)] py-1 pr-2 text-[color:var(--fs-ink)]">
                    {row.row_label}
                  </td>
                  <td className="border-b border-[color:var(--fs-line)] py-1 pr-2 text-[color:var(--fs-ink)]" data-tile-value="true">
                    {formatTileValue(row.value)}
                  </td>
                  {hasComparison ? (
                    <td className="border-b border-[color:var(--fs-line)] py-1 text-[color:var(--fs-ink-muted)]">
                      {row.comparison === null ? 'No comparison stored.' : formatTileValue(row.comparison)}
                    </td>
                  ) : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {payload.rows.length > 0 && payload.no_data_reason ? (
        <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">{payload.no_data_reason}</p>
      ) : null}
      {payload.partial ? (
        <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]">Partly counted for this period.</p>
      ) : null}

      <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]" data-tile-source="true">
        Source: {payload.source}
      </p>
      <p className="m-0 text-[11px] text-[color:var(--fs-ink-muted)]" data-tile-reconciled="true">
        Last reconciled: {payload.last_reconciled_at ? timeWords(payload.last_reconciled_at) : 'not reconciled yet'}
      </p>
    </div>
  );
}
