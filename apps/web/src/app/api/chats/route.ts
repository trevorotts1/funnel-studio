import { getChatsDeps, makeChatsHandlers } from './route-factory';

export const dynamic = 'force-dynamic';

const handlers = makeChatsHandlers(getChatsDeps);

export const GET = handlers.list;
export const POST = handlers.create;
