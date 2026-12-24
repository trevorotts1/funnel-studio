import { getQuizRouteDeps, makeQuizHandlers } from '../quiz-server';

// ICC-4 — the quiz host's real data route: GET returns the stored steps, map
// and previews for this signed-in company's quiz; POST accepts the quiz host's
// read commands and refuses changes plainly until the engine is connected.
export const dynamic = 'force-dynamic';

const handlers = makeQuizHandlers(getQuizRouteDeps);

export const GET = handlers.get;
export const POST = handlers.post;
