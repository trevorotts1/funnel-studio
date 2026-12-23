import { blockMapSchema } from './blocks';
import {
  designSchema,
  historyListSchema,
  linksSchema,
  mapSchema,
  pictureCardSchema,
  quizStepsSchema,
  stoppedCardSchema,
  versionsListSchema,
} from './cards';
import {
  approvalSchema,
  chatSchema,
  connectionReportSchema,
  connectionToolsSchema,
  interfaceCallSchema,
  jobStateSchema,
  moveFileSchema,
  passSchema,
  turnSchema,
} from './cloud';
import { appCommandSchema } from './commands';
import { headerLineSchema, originTagSchema } from './header';
import { partSlotsSchema } from './slots';
import { tileDataSchema, tileRequestSchema } from './tiles';

// Every shape named in docs/CONTRACT.md, with one sample file each under
// apps/web/tests/fixtures/<shape>.json.
export const SHAPES = {
  'origin-tag': originTagSchema,
  'header-line': headerLineSchema,
  'app-command': appCommandSchema,
  'block-map': blockMapSchema,
  'picture-card': pictureCardSchema,
  'stopped-card': stoppedCardSchema,
  'history-list': historyListSchema,
  'versions-list': versionsListSchema,
  'map': mapSchema,
  'links': linksSchema,
  'tile-data': tileDataSchema,
  'tile-request': tileRequestSchema,
  'quiz-steps': quizStepsSchema,
  'design': designSchema,
  'part-slots': partSlotsSchema,
  'chat': chatSchema,
  'turn': turnSchema,
  'job-state': jobStateSchema,
  'connection-report': connectionReportSchema,
  'approval': approvalSchema,
  'interface-call': interfaceCallSchema,
  'pass': passSchema,
  'move-file': moveFileSchema,
  'connection-tools': connectionToolsSchema,
} as const;

export type ShapeName = keyof typeof SHAPES;

export const SHAPE_NAMES = Object.keys(SHAPES) as ShapeName[];

export function sampleFileForShape(name: ShapeName): string {
  return `${name}.json`;
}
