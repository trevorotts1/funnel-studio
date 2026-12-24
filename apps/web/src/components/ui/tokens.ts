// The one token file for Funnel Studio's look (F65).
// Every colour, spacing step, corner, type size and width used by the app lives
// here. No other file under apps/web/src writes a colour of its own; the unit
// test frame.test.ts fails on a colour written anywhere else.
//
// Brand colours are copied once from BlackCEO Command Center's brand tokens
// (green scale, semantic green and amber). The one accent is BlackCEO gold
// (the sketch page's accent), never another product's colour. Nothing is read
// from Command Center at run time.

export type Look = 'dark' | 'light';
export type MenuWidth = 'rail' | 'wide';

export const LOOKS: readonly Look[] = ['dark', 'light'];
export const MENU_WIDTHS: readonly MenuWidth[] = ['rail', 'wide'];
export const DEFAULT_LOOK: Look = 'dark';
export const DEFAULT_MENU_WIDTH: MenuWidth = 'rail';

export const PHONE_BREAKPOINT = 768;
export const SETUP_STEP_COUNT = 8;

// Under 768 pixels the phone layout is used (the menu is a drawer).
export function isPhoneWidth(width: number): boolean {
  return width < PHONE_BREAKPOINT;
}

export const COLOURS = {
  dark: {
    bg: '#0B0E16',
    panel: '#141824',
    panelRaised: '#1B2030',
    line: '#262C3D',
    ink: '#EEF0F5',
    inkMuted: '#8D94A8',
    accent: '#C9A227',
    accentInk: '#111111',
    accentSoft: 'rgba(201, 162, 39, 0.16)',
    accentSoftStrong: 'rgba(201, 162, 39, 0.28)',
    focus: '#F0D06A',
    green: '#43A047',
    greenInk: '#FFFFFF',
    greenSoft: 'rgba(67, 160, 71, 0.16)',
    amber: '#D98A1F',
    amberInk: '#1A1D26',
    amberSoft: 'rgba(217, 138, 31, 0.16)',
    danger: '#EF4444',
    overlay: 'rgba(5, 7, 12, 0.72)',
    skeleton: '#1B2030',
    skeletonLine: '#262C3D',
    paper: '#FFFFFF',
  },
  light: {
    bg: '#EEF0F4',
    panel: '#FFFFFF',
    panelRaised: '#F5F6F9',
    line: '#DFE2EA',
    ink: '#1A1D26',
    inkMuted: '#667085',
    accent: '#C9A227',
    accentInk: '#111111',
    accentSoft: 'rgba(201, 162, 39, 0.22)',
    accentSoftStrong: 'rgba(201, 162, 39, 0.32)',
    focus: '#8A6D12',
    green: '#43A047',
    greenInk: '#FFFFFF',
    greenSoft: 'rgba(67, 160, 71, 0.15)',
    amber: '#B36A12',
    amberInk: '#FFFFFF',
    amberSoft: 'rgba(217, 138, 31, 0.18)',
    danger: '#DC2626',
    overlay: 'rgba(26, 29, 38, 0.45)',
    skeleton: '#F5F6F9',
    skeletonLine: '#DFE2EA',
    paper: '#FFFFFF',
  },
} as const;

export const SPACING = {
  xs: '4px',
  sm: '8px',
  md: '12px',
  lg: '16px',
  xl: '24px',
  xxl: '32px',
} as const;

export const RADII = {
  small: '8px',
  panel: '12px',
  pill: '999px',
} as const;

export const TYPE_SCALE = {
  label: '11px',
  body: '13px',
  title: '18px',
  home: '32px',
  lineHeight: '1.45',
} as const;

export const SIZES = {
  row: '32px',
  menuRail: '44px',
  menuWide: '180px',
  chatList: '290px',
  homeBox: '740px',
  conversationMax: '900px',
  agentMin: '320px',
  agentShare: '25%',
  agentMax: '420px',
  phoneMax: `${PHONE_BREAKPOINT - 1}px`,
  drawer: 'min(85vw, 280px)',
} as const;

export const MOTION_MS = 150;

const COLOUR_VARS: Record<keyof (typeof COLOURS)['dark'], string> = {
  bg: '--fs-bg',
  panel: '--fs-panel',
  panelRaised: '--fs-panel-raised',
  line: '--fs-line',
  ink: '--fs-ink',
  inkMuted: '--fs-ink-muted',
  accent: '--fs-accent',
  accentInk: '--fs-accent-ink',
  accentSoft: '--fs-accent-soft',
  accentSoftStrong: '--fs-accent-soft-strong',
  focus: '--fs-focus',
  green: '--fs-green',
  greenInk: '--fs-green-ink',
  greenSoft: '--fs-green-soft',
  amber: '--fs-amber',
  amberInk: '--fs-amber-ink',
  amberSoft: '--fs-amber-soft',
  danger: '--fs-danger',
  overlay: '--fs-overlay',
  skeleton: '--fs-skeleton',
  skeletonLine: '--fs-skeleton-line',
  paper: '--fs-paper',
};

function colourBlock(selector: string, look: Look): string {
  const palette = COLOURS[look];
  const lines = (Object.keys(COLOUR_VARS) as Array<keyof typeof COLOUR_VARS>).map(
    (key) => `${COLOUR_VARS[key]}: ${palette[key]};`,
  );
  return `${selector} { ${lines.join(' ')} }`;
}

function scaleBlock(): string {
  return [
    ':root {',
    `--fs-space-xs: ${SPACING.xs};`,
    `--fs-space-sm: ${SPACING.sm};`,
    `--fs-space-md: ${SPACING.md};`,
    `--fs-space-lg: ${SPACING.lg};`,
    `--fs-space-xl: ${SPACING.xl};`,
    `--fs-space-xxl: ${SPACING.xxl};`,
    `--fs-radius-small: ${RADII.small};`,
    `--fs-radius-panel: ${RADII.panel};`,
    `--fs-radius-pill: ${RADII.pill};`,
    `--fs-text-label: ${TYPE_SCALE.label};`,
    `--fs-text-body: ${TYPE_SCALE.body};`,
    `--fs-text-title: ${TYPE_SCALE.title};`,
    `--fs-text-home: ${TYPE_SCALE.home};`,
    `--fs-line-height: ${TYPE_SCALE.lineHeight};`,
    `--fs-row: ${SIZES.row};`,
    `--fs-menu-rail: ${SIZES.menuRail};`,
    `--fs-menu-wide: ${SIZES.menuWide};`,
    `--fs-chat-list: ${SIZES.chatList};`,
    `--fs-home-box: ${SIZES.homeBox};`,
    `--fs-conversation-max: ${SIZES.conversationMax};`,
    `--fs-agent-min: ${SIZES.agentMin};`,
    `--fs-agent-share: ${SIZES.agentShare};`,
    `--fs-agent-max: ${SIZES.agentMax};`,
    `--fs-drawer: ${SIZES.drawer};`,
    `--fs-motion-fast: ${MOTION_MS}ms;`,
    '}',
  ].join(' ');
}

// Injected once by app/layout.tsx. Dark is the :root default; light is chosen by
// setting data-look="light" on :root or on the app frame wrapper.
export const TOKEN_CSS = [
  colourBlock(':root, .fs-app[data-look="dark"]', 'dark'),
  colourBlock(':root[data-look="light"], .fs-app[data-look="light"]', 'light'),
  scaleBlock(),
].join('\n');
