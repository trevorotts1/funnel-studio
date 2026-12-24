// For engine/tests/F80: the page screen as the app shows it, from the records and files the engine really kept.
import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { installFakeDom } from './fake-dom';
import { EditorHost } from '../../src/app/p/[campaign]/[page]/editor-host';
import { setMemorySession } from '../../src/lib/auth/client';
import { readEnginePicture, type EngineFiles } from '../../src/lib/engine-files';
import { storedPage } from '../../src/lib/stored-page';

type Stored = Record<string, any>;
const { company, run, page, records, files } = JSON.parse(readFileSync(0, 'utf8')) as {
  company: string; run: string; page: string; records: Stored[]; files: Record<string, string>;
};
const engine: EngineFiles = {
  record: async (owner, kind, id, revision) =>
    (records.find((entry) => owner === entry.client_id && entry.kind === kind && entry.record_id === id && entry.revision === revision) as never) ?? null,
  media: async () => null,
  file: async (path) => (files[path] ? Buffer.from(files[path], 'base64') : null),
};
let picture: Blob | null = null;
URL.createObjectURL = (blob) => ((picture = blob as Blob), 'blob:shown');
const { document, window } = installFakeDom();
Object.assign(window, { addEventListener() {}, removeEventListener() {} });
Object.assign(globalThis, {
  document,
  window,
  IS_REACT_ACT_ENVIRONMENT: true,
  fetch: async (input: unknown) => {
    const url = String(input);
    if (url.startsWith('/api/records?kind=page&')) return Response.json({ ok: true, page: storedPage(records, page) });
    const ref = /^\/api\/files\/([^?]+)/.exec(url)?.[1];
    const bytes = ref ? await readEnginePicture(engine, company, decodeURIComponent(ref)) : null;
    return new Response(bytes as BodyInit | null, { status: bytes ? 200 : 404 });
  },
});
setMemorySession({ token: 'framed-session' });
const container = document.createElement('div');
document.body.appendChild(container);
async function show() {
  await act(async () => createRoot(container as unknown as Element).render(createElement(EditorHost, { campaign: run, page: page.slice(run.length + 1), revision: 1 })));
  for (let turn = 0; turn < 20; turn += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
  const kept = picture as Blob | null;
  console.log(JSON.stringify({ text: container.textContent, picture: kept ? Buffer.from(await kept.arrayBuffer()).toString('base64') : null }));
  process.exit(0);
}
void show();
