// F110: Next.js configuration and the preview guard.
// The guard reads the names per environment from supabase/config/environments.json
// (names only, never a value). A preview build that holds a Live-only setting
// fails here before any page or route is built (F110-A2, docs/RELEASING.md).
import { assertBuildEnvironment } from '../../supabase/config/environments.mjs';

assertBuildEnvironment(process.env);

/** @type {import('next').NextConfig} */
const nextConfig = {};

export default nextConfig;
