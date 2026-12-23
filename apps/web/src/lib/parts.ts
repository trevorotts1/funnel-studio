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
];

export function isPartAvailable(part: ScreenPart): boolean {
  return part.available !== false;
}

export function foldedSlots(parts: readonly ScreenPart[] = PARTS): Set<string> {
  return new Set(parts.filter(isPartAvailable).map((part) => part.slot));
}
