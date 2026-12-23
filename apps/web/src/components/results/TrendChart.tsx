'use client';

import * as React from 'react';
import { CartesianGrid, Line, LineChart, XAxis, YAxis } from 'recharts';
import type { Measure, TileData } from '../../lib/tiles';

// The wide trend tile's line. Loaded in the browser only; the same numbers are
// always drawn as text beside it (F88-A5), so a reader without the chart loses
// nothing.

export type TrendChartProps = {
  rows: TileData['rows'];
  measure: Measure;
};

export function TrendChart({ rows }: TrendChartProps) {
  const data = rows.map((row) => ({
    label: row.row_label,
    value: typeof row.value === 'number' ? row.value : null,
  }));
  return (
    <div className="fs-results-chart" aria-hidden="true">
      <LineChart width={600} height={180} data={data} margin={{ top: 8, right: 12, bottom: 8, left: 0 }}>
        <CartesianGrid stroke="var(--fs-line)" strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="label" tick={{ fill: 'var(--fs-ink-muted)', fontSize: 11 }} stroke="var(--fs-line)" />
        <YAxis width={44} tick={{ fill: 'var(--fs-ink-muted)', fontSize: 11 }} stroke="var(--fs-line)" />
        <Line
          type="monotone"
          dataKey="value"
          stroke="var(--fs-accent)"
          strokeWidth={2}
          dot={false}
          isAnimationActive={false}
          connectNulls={false}
        />
      </LineChart>
    </div>
  );
}

export default TrendChart;
