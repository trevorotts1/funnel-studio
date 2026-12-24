'use client';

import * as React from 'react';
import { EditorBlocks } from '../../components/blocks/EditorBlocks';
import { EditorSelection } from '../../components/select/EditorSelection';
import { HistoryControls, PageChooser, SavedMark } from '../../components/history';
import { loadEditorPictures, loadVersionRecords } from '../../components/editor/command-client';
import type { EditorSlots } from '../../components/editor/EditorFrame';
import { openAppHref } from '../../components/frame/open-app';
import { announceAgentEntry } from '../../lib/blocks';
import { pagePalette } from '../../lib/edit';
import type { VersionChoice } from '../../lib/history';
import { splitPageRef } from '../../lib/preview';

// Another version is another page with its own address, so the address, the
// docked agent and the block map all move to it together.
function openVersion(choice: VersionChoice, page_ref: string): void {
  if (choice.page_ref === page_ref) return;
  const { campaign, page } = splitPageRef(choice.page_ref);
  openAppHref(`/p/${encodeURIComponent(campaign)}/${encodeURIComponent(page)}?revision=${choice.revision}`);
}

// F80's editor slots: F81 selection, F82 section and picture bars, F83 page
// chooser, saved mark and history controls (docs/CONTRACT.md section 5).
// ICC-3: the command runner and revision callback come from the host through
// EditorFrame's slot props; SavedMark reads stored outcomes and sends nothing.
export function makeEditorSlots(): EditorSlots {
  return {
    'editor-selection': (props) => (
      <EditorSelection
        page_ref={props.page_ref}
        revision={props.revision}
        block_map={props.block_map}
        html={props.html}
        palette={pagePalette(props.html ?? '', props.brand_colours)}
        run_command={props.run_command}
        on_revision={props.on_revision}
        on_select_block={props.on_select_block}
      />
    ),
    'editor-blocks': (props) => (
      <EditorBlocks
        page_ref={props.page_ref}
        revision={props.revision}
        block_map={props.block_map}
        selected_block_id={props.selected_block_id}
        run_command={props.run_command}
        on_revision={props.on_revision}
        on_select_block={props.on_select_block}
        on_agent_entry={announceAgentEntry}
        load_media={loadEditorPictures}
        hidden_block_ids={props.hidden_block_ids}
      />
    ),
    'editor-page-chooser': (props) => (
      <PageChooser
        page_ref={props.page_ref}
        revision={props.revision}
        run_command={props.run_command}
        on_load_revision={props.on_revision}
        on_choose_version={(choice) => openVersion(choice, props.page_ref)}
        load_version_b_records={loadVersionRecords}
      />
    ),
    'editor-saved-mark': (props) => <SavedMark {...props} />,
    'editor-history': (props) => (
      <HistoryControls
        page_ref={props.page_ref}
        revision={props.revision}
        run_command={props.run_command}
        on_revision_change={props.on_revision}
        on_view_revision={props.on_view_revision}
      />
    ),
  };
}
