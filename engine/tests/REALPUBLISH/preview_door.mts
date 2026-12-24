// The app's own answers about a page job's preview address, for one job. Run in apps/web, as its unit tests are.
import { createSupabaseAdminClient } from '../../../apps/web/src/lib/auth/supabase';
import { confirmPreview, ownPageHosts } from '../../../apps/web/src/lib/job-runner';

process.env.APP_ADDRESS = 'https://studio.example.test';
const { job, link, aliases } = JSON.parse(process.argv[2]);
const app = {
  client: createSupabaseAdminClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!),
  fetchImpl: ((_: string, init: RequestInit) => fetch(process.env.ENGINE_ADDRESS!, init)) as typeof fetch,
  resolveCname: async (host: string): Promise<string[]> => aliases[host] ?? [], // the public name service
};
console.log(JSON.stringify(link ? await confirmPreview(app, job, link) : await ownPageHosts(app, job)));
process.exit(0);
