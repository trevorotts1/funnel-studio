// One client's box: Command Center's own pairing, pass, link and move routes and its own Funnel Studio page, over a new
// database, run from a checkout of blackceo-command-center (the working folder). The rest of Command Center is
// not started. The one thing stood in for is Cloudflare Access: /walk/sign-in gives the owner's signed session.
// Settings: WALK_PORT, WALK_OWNER, and Command Center's own (CC_PUBLIC_URL, FUNNEL_STUDIO_APP_URL, ...).
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const load = (path: string) => import(pathToFileURL(join(root, path)).href);
const HOST = '127.0.0.1';
const OWNER = process.env.WALK_OWNER as string;
process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
  [HOST]: { tenantId: 'walk', companyId: 'default', kind: 'self', installationId: 'walk', subjects: [OWNER] },
});

async function main(): Promise<void> {
  const [pair, pass, link, move, tenant] = await Promise.all([
    load('src/app/api/funnel-studio/pair/route.ts'),
    load('src/app/api/funnel-studio/pass/route.ts'),
    load('src/app/api/funnel-studio/link/route.ts'),
    load('src/app/api/funnel-studio/move/route.ts'),
    load('src/lib/auth/tenant-context.ts'),
  ]);
  const need = createRequire(join(root, 'package.json'));
  const { build } = need('esbuild');
  const { NextRequest } = need('next/server');
  const page = await build({
    stdin: {
      contents: `import * as React from 'react'; import { createRoot } from 'react-dom/client';
        import Page from './src/components/funnel-studio-frame/FunnelStudioFramePage';
        createRoot(document.getElementById('root')!).render(React.createElement(Page));`,
      loader: 'ts',
      resolveDir: root,
    },
    bundle: true,
    write: false,
    platform: 'browser',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
  });
  const script = page.outputFiles[0].text as string;
  const routes: Record<string, (request: Request) => Promise<Response>> = {
    'GET /api/funnel-studio/pair': pair.GET,
    'POST /api/funnel-studio/pair': pair.POST,
    'POST /api/funnel-studio/pass': pass.POST,
    'POST /api/funnel-studio/link': link.POST,
    'GET /api/funnel-studio/move': move.GET,
    'POST /api/funnel-studio/move': move.POST,
    'GET /page.js': async () => new Response(script, { headers: { 'content-type': 'text/javascript' } }),
    // The frame fills the window, as Command Center's stylesheet makes it; that stylesheet is not built here.
    'GET /funnel-studio': async () =>
      new Response(
        '<!doctype html><style>iframe{width:100%;height:90vh}</style><div id="root"></div><script src="/page.js"></script>',
        { headers: { 'content-type': 'text/html' } },
      ),
    'GET /walk/sign-in': async () => {
      const token = await tenant.signTenantGrant({
        purpose: 'session', tenantId: 'walk', companyId: 'default', subject: OWNER, host: HOST,
        installationId: 'walk', exp: Math.floor(Date.now() / 1000) + 3600, nonce: 'walk',
      });
      return new Response('signed in', {
        headers: { 'set-cookie': `${tenant.TENANT_SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax` },
      });
    },
  };

  createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    const route = routes[`${req.method} ${url.pathname}`];
    const answer = route
      ? await route(
          new NextRequest(url, {
            method: req.method,
            headers: Object.entries(req.headers).map(([name, value]) => [name, String(value)] as [string, string]),
            body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
          }),
        ).catch((error: unknown) => new Response(String(error), { status: 500 }))
      : new Response('not in the walk', { status: 404 });
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
  }).listen(Number(process.env.WALK_PORT), HOST);
}

void main();
