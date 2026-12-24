"""Serves apps/web/api/engine.py the way Vercel does: its `handler` class behind one address, and nothing of our own.
Settings: WALK_PORT, and the engine's own."""
import importlib.util
import os
from http.server import ThreadingHTTPServer
from pathlib import Path

ENTRY = Path(__file__).resolve().parents[2] / "api" / "engine.py"
spec = importlib.util.spec_from_file_location("walk_engine_entry", ENTRY)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
ThreadingHTTPServer(("127.0.0.1", int(os.environ["WALK_PORT"])), module.handler).serve_forever()
