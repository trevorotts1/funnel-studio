// The menu of Funnel Studio (F65, S1): the top entry, four groups and thirteen
// entries in the order of S1, drawn the same way as a thin rail and as the wide
// menu. An entry whose screen is not folded in yet is greyed with "coming in
// this build" and cannot be opened.

import { normalizePath } from '../components/frame/access';

export type NavIcon =
  | 'agent'
  | 'team'
  | 'ideas'
  | 'alerts'
  | 'ads'
  | 'results'
  | 'pages'
  | 'quizzes'
  | 'tests'
  | 'leads'
  | 'brain'
  | 'settings'
  | 'help';

export type NavEntry = {
  id: string;
  label: string;
  icon: NavIcon;
  href: string;
  slot: string;
  aliases?: readonly string[];
  dot?: 'alerts';
};

export type NavGroupId = 'know' | 'traffic' | 'funnels' | 'workspace';

export type NavGroup = {
  id: NavGroupId;
  label: string;
  entries: readonly NavEntry[];
};

export const NAV_TOP: NavEntry = {
  id: 'agent',
  label: 'Your agent',
  icon: 'agent',
  href: '/c/new',
  slot: 'screen:conversation',
  aliases: ['/c/'],
};

export const NAV_GROUPS: readonly NavGroup[] = [
  {
    id: 'know',
    label: 'Know',
    entries: [
      { id: 'team', label: 'Team', icon: 'team', href: '/team', slot: 'screen:team' },
      { id: 'ideas', label: 'Ideas', icon: 'ideas', href: '/ideas', slot: 'screen:ideas' },
      { id: 'alerts', label: 'Alerts', icon: 'alerts', href: '/alerts', slot: 'screen:alerts', dot: 'alerts' },
    ],
  },
  {
    id: 'traffic',
    label: 'Traffic',
    entries: [{ id: 'ads', label: 'Ads', icon: 'ads', href: '/ads', slot: 'screen:ads' }],
  },
  {
    id: 'funnels',
    label: 'Funnels',
    entries: [
      { id: 'results', label: 'Results', icon: 'results', href: '/results', slot: 'screen:results' },
      { id: 'pages', label: 'Pages', icon: 'pages', href: '/pages', slot: 'screen:pages', aliases: ['/p/'] },
      { id: 'quizzes', label: 'Quizzes', icon: 'quizzes', href: '/quizzes', slot: 'screen:quizzes', aliases: ['/q/'] },
      { id: 'tests', label: 'Tests', icon: 'tests', href: '/tests', slot: 'screen:tests' },
      { id: 'leads', label: 'Leads', icon: 'leads', href: '/leads', slot: 'screen:leads' },
    ],
  },
  {
    id: 'workspace',
    label: 'Workspace',
    entries: [
      { id: 'brain', label: 'Brain', icon: 'brain', href: '/brain', slot: 'screen:brain' },
      { id: 'settings', label: 'Settings', icon: 'settings', href: '/settings', slot: 'screen:settings' },
      { id: 'help', label: 'Help', icon: 'help', href: '/help', slot: 'screen:help' },
    ],
  },
];

export const NAV_ENTRIES: readonly NavEntry[] = [
  NAV_TOP,
  ...NAV_GROUPS.flatMap((group) => group.entries),
];

export const COMING_IN_BUILD = 'coming in this build';

export function isEntryFolded(entry: NavEntry, slots: ReadonlySet<string>): boolean {
  return slots.has(entry.slot);
}

export function activeEntryForPath(pathname: string | null | undefined): string | null {
  const path = normalizePath(pathname);
  for (const entry of NAV_ENTRIES) {
    if (path === entry.href || path.startsWith(`${entry.href}/`)) return entry.id;
    for (const alias of entry.aliases ?? []) {
      if (path === alias.replace(/\/$/, '') || path.startsWith(alias)) return entry.id;
    }
  }
  return null;
}
