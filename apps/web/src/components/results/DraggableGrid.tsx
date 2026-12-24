'use client';

import * as React from 'react';
import ReactGridLayout, { noCompactor, useContainerWidth, type Layout } from 'react-grid-layout';
import 'react-grid-layout/css/styles.css';
import 'react-resizable/css/styles.css';
import { GRID_COLUMNS, GRID_MARGIN, GRID_ROW_HEIGHT, type LayoutItem } from '../../lib/tiles';

// The Arrange grid on a wide screen: react-grid-layout (F64's scaffold) drags
// each tile by its top and resizes it by its bottom-right corner. This file is
// loaded only in the browser after mount, so no server render or unit test
// touches a browser layout.

export type DraggableGridProps = {
  layout: readonly LayoutItem[];
  onLayoutChange: (items: LayoutItem[]) => void;
  children: React.ReactNode;
};

export function DraggableGrid({ layout, onLayoutChange, children }: DraggableGridProps) {
  const { width, containerRef, mounted } = useContainerWidth({ measureBeforeMount: false, initialWidth: 1200 });
  const gridLayout: Layout = layout.map((item) => ({
    i: item.i,
    x: item.x,
    y: item.y,
    w: item.w,
    h: item.h,
    minW: 2,
    minH: 2,
  }));

  return (
    <div ref={containerRef} className="fs-results-grid" data-arrange="true">
      {mounted ? (
        <ReactGridLayout
          className="fs-results-rgl"
          layout={gridLayout}
          width={width}
          gridConfig={{ cols: GRID_COLUMNS, rowHeight: GRID_ROW_HEIGHT, margin: [GRID_MARGIN, GRID_MARGIN] }}
          dragConfig={{
            enabled: true,
            handle: '.fs-tile-handle',
            cancel: '.fs-tile-menu, button, input, select, a, details',
          }}
          resizeConfig={{ enabled: true, handles: ['se'] }}
          compactor={noCompactor}
          onLayoutChange={(next) =>
            onLayoutChange(
              next.map((item) => ({ i: String(item.i), x: item.x, y: item.y, w: item.w, h: item.h })),
            )
          }
        >
          {children}
        </ReactGridLayout>
      ) : (
        <div className="fs-results-tiles">{children}</div>
      )}
    </div>
  );
}

export default DraggableGrid;
