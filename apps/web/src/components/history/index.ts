// F83 — versions, experiments, history, undo and redo (S6).
//
// The three parts F80's editor top bar hosts through its slots:
//   editor-page-chooser -> PageChooser
//   editor-saved-mark   -> SavedMark
//   editor-history      -> HistoryControls (with OlderVersionMark for the frame)
export { PageChooser, type PageChooserProps, type PageChooserSlotProps } from './PageChooser';
export { SavedMark, savedMarkInfoFor, type SavedMarkProps } from './SavedMark';
export { HistoryControls, OlderVersionMark, type HistoryControlsProps } from './HistoryControls';
export { HISTORY_CSS } from './styles';
