'use client';

import * as React from 'react';
import { EditorFrame } from '../../../components/editor/EditorFrame';
import { MapView } from '../../../components/map/MapView';
import { QuizStepView } from '../../../components/quiz/QuizStepView';
import { makeEditorSlots } from '../../p/editor-slots';

// S9 — the quiz step view with its inner parts: F80's editor frame and F85's map.
export function QuizStepViewHost({ quiz_id }: { quiz_id: string }) {
  return (
    <QuizStepView
      quiz_id={quiz_id}
      editor_frame={(props) => (
        <EditorFrame
          page_ref={props.page_ref}
          revision={props.revision}
          quiz_id={props.quiz_id}
          slots={makeEditorSlots()}
        />
      )}
      map_view={(props) => <MapView target={props.target} />}
    />
  );
}
