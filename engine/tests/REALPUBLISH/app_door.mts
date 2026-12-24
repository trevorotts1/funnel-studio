// The app's real address for the write gate, on a port of this machine. Run in apps/web, as its unit tests are.
import { createServer } from 'node:http';
import { GET } from '../../../apps/web/src/app/api/launch-approvals/[approvalId]/route';

const server = createServer(async (asked, answer) => {
  const approvalId = decodeURIComponent((asked.url ?? '').split('/').pop() ?? '');
  const told = await GET(new Request(`https://studio.example.test${asked.url}`, { headers: { authorization: asked.headers.authorization ?? '' } }), {
    params: Promise.resolve({ approvalId }),
  });
  answer.writeHead(told.status, { 'content-type': 'application/json' }).end(await told.text());
});
server.listen(0, '127.0.0.1', () => console.log((server.address() as { port: number }).port));
