import { getEventsDeps, makeEventsHandlers } from '../../../components/steps/events-server';

export const dynamic = 'force-dynamic';

const handlers = makeEventsHandlers(getEventsDeps);

export const GET = handlers.get;
