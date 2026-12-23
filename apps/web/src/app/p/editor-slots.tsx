'use client';

import * as React from 'react';
import { EditorBlocks } from '../../components/blocks/EditorBlocks';
import { EditorSelection } from '../../components/select/EditorSelection';
import { HistoryControls, PageChooser, SavedMark } from '../../components/history';
import type { EditorSlots } from '../../components/editor/EditorFrame';

// F80's editor slots: F81 selection, F82 section and picture bars, F83 page
// chooser, saved mark and history controls (docs/CONTRACT.md section 5).
export function makeEditorSlots(): EditorSlots {
  return {
    'editor-selection': (props) => (
      <EditorSelection page_ref={props.page_ref} revision={props.revision} block_map={props.block_map} />
    ),
    'editor-blocks': (props) => (
      <EditorBlocks
        page_ref={props.page_ref}
        revision={props.revision}
        block_map={props.block_map}
        selected_block_id={props.selected_block_id}
      />
    ),
    'editor-page-chooser': (props) => <PageChooser page_ref={props.page_ref} revision={props.revision} />,
    'editor-saved-mark': (props) => <SavedMark page_ref={props.page_ref} revision={props.revision} />,
    'editor-history': (props) => <HistoryControls page_ref={props.page_ref} revision={props.revision} />,
  };
}
