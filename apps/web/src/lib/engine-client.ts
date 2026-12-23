// Browser code's one way to run an app command: POST /api/command through
// apiFetch, answering the engine's Result or a plain { ok: false } refusal.

import { makeEditorCommandRunner } from '../components/editor/command-client';

export const runAppCommand = makeEditorCommandRunner();
