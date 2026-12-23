'use client';

import * as React from 'react';
import { AddTileWindow } from '../../components/asktile/AddTileWindow';
import {
  ResultsScreen,
  type AddTileSlotProps,
  type ResultsScreenProps,
} from '../../components/results/ResultsScreen';
import {
  makeTileCommandRunner,
  makeTileWordsSender,
} from '../../components/results/tile-command-client';
import type { SendWords, TileCommandRunner } from '../../lib/tile-request';

// R4 — the Results host. F89's Add tile window is mounted in F88's add_tile
// slot with its two real suppliers: the F95 tile command door (tile.request
// and tile.data) and F75's docked conversation sender. "Add" hands the checked
// tile request straight to the Results arrange reducer.

export type AddTileSlotDeps = {
  run_command?: TileCommandRunner;
  send_words?: SendWords;
};

export function makeAddTileSlot(deps: AddTileSlotDeps = {}) {
  const run_command = deps.run_command ?? makeTileCommandRunner();
  const send_words = deps.send_words ?? makeTileWordsSender();
  return function addTileSlot(props: AddTileSlotProps): React.ReactNode {
    return (
      <AddTileWindow
        dashboard_name={props.dashboard_name}
        open
        onClose={props.on_close}
        onAdd={(tile) => props.on_add(tile.request)}
        run_command={run_command}
        send_words={send_words}
        filters={props.filters}
      />
    );
  };
}

const realAddTileSlot = makeAddTileSlot();

export type ResultsHostProps = Omit<ResultsScreenProps, 'add_tile'> & {
  add_tile_deps?: AddTileSlotDeps;
};

export function ResultsHost(props: ResultsHostProps) {
  const { add_tile_deps, ...screenProps } = props;
  const add_tile = React.useMemo(
    () => (add_tile_deps ? makeAddTileSlot(add_tile_deps) : realAddTileSlot),
    [add_tile_deps],
  );
  return <ResultsScreen {...screenProps} add_tile={add_tile} />;
}

export default ResultsHost;
