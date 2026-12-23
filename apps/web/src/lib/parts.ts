// The integrator's parts list: one line per screen piece folded into the frame.
// F65 creates this file with the frame's own lines; after that only the
// integrator adds one line as each screen piece is folded in. The menu greys an
// entry whose slot is not in this list, and the one browser test opens every
// path listed here.
//
// Add a line (slot names come from docs/CONTRACT.md section 5):
//   { piece: 'F74', screen: 'S3', slot: 'screen:home', path: '/', label: 'Home' },
// Leave `available` out once the piece is folded in; set it to false to grey it.

export type ScreenPart = {
  piece: string;
  screen: string;
  slot: string;
  path: string;
  label: string;
  available?: boolean;
};

export const PARTS: ScreenPart[] = [
  { piece: 'F65', screen: 'S0', slot: 'frame', path: '/', label: 'The frame' },
  { piece: 'F65', screen: 'S1', slot: 'menu', path: '/', label: 'The menu' },
  { piece: 'F73', screen: 'S2', slot: 'chat-list', path: '/c/new', label: 'Chats' },
  { piece: 'F74', screen: 'S3', slot: 'screen:home', path: '/', label: 'Home' },
  { piece: 'F75', screen: 'S4', slot: 'screen:conversation', path: '/c/new', label: 'Your agent' },
  { piece: 'F80', screen: 'S6', slot: 'screen:editor', path: '/p/campaign/page', label: 'Page editor' },
  { piece: 'F84', screen: 'S9', slot: 'screen:quiz', path: '/q/quiz', label: 'Quiz view' },
  { piece: 'F86', screen: 'S7', slot: 'screen:brain', path: '/brain', label: 'Brain' },
  { piece: 'F88', screen: 'S8', slot: 'screen:results', path: '/results', label: 'Results' },
  { piece: 'F112', screen: 'S7', slot: 'connect-window', path: '/brain', label: 'Convert & Flow' },
  { piece: 'F90', screen: 'S11', slot: 'screen:pages', path: '/pages', label: 'Pages' },
  { piece: 'F90', screen: 'S11', slot: 'screen:quizzes', path: '/quizzes', label: 'Quizzes' },
  { piece: 'F90', screen: 'S11', slot: 'screen:tests', path: '/tests', label: 'Tests' },
  { piece: 'F90', screen: 'S11', slot: 'screen:leads', path: '/leads', label: 'Leads' },
  { piece: 'F91', screen: 'S11', slot: 'screen:ads', path: '/ads', label: 'Ads' },
  { piece: 'F91', screen: 'S11', slot: 'screen:alerts', path: '/alerts', label: 'Alerts' },
  { piece: 'F91', screen: 'S11', slot: 'screen:ideas', path: '/ideas', label: 'Ideas' },
  { piece: 'F91', screen: 'S11', slot: 'screen:team', path: '/team', label: 'Team' },
  { piece: 'F91', screen: 'S11', slot: 'screen:settings', path: '/settings', label: 'Settings' },
  { piece: 'F91', screen: 'S11', slot: 'screen:help', path: '/help', label: 'Help' },
];

export function isPartAvailable(part: ScreenPart): boolean {
  return part.available !== false;
}

export function foldedSlots(parts: readonly ScreenPart[] = PARTS): Set<string> {
  return new Set(parts.filter(isPartAvailable).map((part) => part.slot));
}
