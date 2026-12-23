import * as React from 'react';
import { EmbedFrame } from '../embed-frame';
import { matchAppRoute, splitEmbedPath } from '../../../components/frame/access';
import { NotFoundContent } from '../../../components/frame/NotFoundContent';
import HomePage from '../../page';
import BrainPage from '../../brain/page';
import PagesPage from '../../pages/page';
import QuizzesPage from '../../quizzes/page';
import TestsPage from '../../tests/page';
import LeadsPage from '../../leads/page';
import ConversationPage from '../../c/[chatId]/page';
import PageEditorRoute from '../../p/[campaign]/[page]/page';
import QuizPage from '../../q/[quiz]/page';
import { AdsScreen } from '../../../components/more/AdsScreen';
import { AlertsScreen } from '../../../components/more/AlertsScreen';
import { IdeasScreen } from '../../../components/more/IdeasScreen';
import { TeamScreen } from '../../../components/more/TeamScreen';
import { SettingsScreen } from '../../../components/more/SettingsScreen';
import { HelpScreen } from '../../../components/more/HelpScreen';
import { WhoLooked } from '../../../components/who-looked';
import { TodayLimits } from '../../../components/limits/TodayLimits';

// The framed entry (F96). One page serves /embed and every /embed/... address
// so the framed app never does a full page load. The middleware's frame rule
// allows only paired Command Center addresses to frame it. The page itself
// carries no cookie and no box list; the session arrives as a browser message.
export const dynamic = 'force-dynamic';

type Query = Record<string, string | string[] | undefined>;
type PathParams = { path?: string[] };
type Awaitable<T> = T | Promise<T>;
type PageProps = {
  params?: Awaitable<PathParams>;
  searchParams?: Awaitable<Query>;
};

function readAwaitable<T>(value: T | Promise<T> | undefined, fallback: T): T {
  if (value === undefined) return fallback;
  if (typeof (value as Promise<T>).then === 'function') return React.use(value as Promise<T>);
  return value as T;
}

type ScreenPage = (props: {
  params?: Awaitable<Record<string, string>>;
  searchParams?: Awaitable<Query>;
}) => React.ReactNode;

// A static route this branch does not import yet (F88's /results and later
// screens) is loaded from the app's own page files, so folding a new screen in
// needs no edit here.
async function LazyScreen({ path, query }: { path: string; query: Query }) {
  const dir = path.replace(/^\/+|\/+$/g, '');
  if (!/^[a-z0-9-]+$/i.test(dir)) return <NotFoundContent />;
  try {
    const mod = (await import(`../../${dir}/page`)) as { default?: ScreenPage };
    const Page = mod.default;
    if (!Page) return <NotFoundContent />;
    return <Page params={Promise.resolve({})} searchParams={Promise.resolve(query)} />;
  } catch {
    return <NotFoundContent />;
  }
}

function routeElement(path: string, query: Query): React.ReactNode {
  const route = matchAppRoute(path);
  if (!route) return <NotFoundContent />;
  const searchParams = Promise.resolve(query);
  switch (route.slot) {
    case 'screen:home':
      return <HomePage />;
    case 'screen:conversation':
      return <ConversationPage params={Promise.resolve({ chatId: route.params.chat_id })} />;
    case 'screen:editor':
      return (
        <PageEditorRoute
          params={Promise.resolve({ campaign: route.params.campaign, page: route.params.page })}
          searchParams={searchParams}
        />
      );
    case 'screen:quiz':
      return <QuizPage params={Promise.resolve({ quiz: route.params.quiz_id })} />;
    case 'screen:brain':
      return <BrainPage searchParams={searchParams} />;
    case 'screen:pages':
      return <PagesPage searchParams={searchParams} />;
    case 'screen:quizzes':
      return <QuizzesPage searchParams={searchParams} />;
    case 'screen:tests':
      return <TestsPage searchParams={searchParams} />;
    case 'screen:leads':
      return <LeadsPage searchParams={searchParams} />;
    case 'screen:ads':
      return <AdsScreen />;
    case 'screen:alerts':
      return <AlertsScreen />;
    case 'screen:ideas':
      return <IdeasScreen />;
    case 'screen:team':
      return <TeamScreen />;
    case 'screen:settings':
      return <SettingsScreen who_looked={<WhoLooked />} today_limits={<TodayLimits />} />;
    case 'screen:help':
      return <HelpScreen />;
    default:
      return <LazyScreen path={path} query={query} />;
  }
}

export default function EmbedPage({ params, searchParams }: PageProps) {
  const resolvedParams = readAwaitable(params, {});
  const query = readAwaitable(searchParams, {});
  const segments = Array.isArray(resolvedParams.path) ? resolvedParams.path : [];
  const { path } = splitEmbedPath(`/embed${segments.length ? `/${segments.join('/')}` : ''}`);
  return <EmbedFrame>{routeElement(path, query)}</EmbedFrame>;
}
