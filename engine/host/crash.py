"""The server log's one line about a crash that the owner sees only as plain words."""
from __future__ import annotations

import sys
import traceback
from pathlib import Path


def log_crash(what: str, why: BaseException) -> None:
    """What was asked, the kind of each fault in the chain and the lines of code it came through.  Never a fault's own
    words, nor what was sent: they may hold a key, a company's facts or a model's thinking."""
    faults, seen, fault = [], set(), why
    while fault is not None and id(fault) not in seen:
        seen.add(id(fault))
        code = getattr(fault, "sqlstate", None) or getattr(fault, "code", None)
        came = " < ".join(f"{Path(frame.filename).name}:{frame.lineno} {frame.name}"
                          for frame in reversed(traceback.extract_tb(fault.__traceback__)[-8:]))
        faults.append(f"{type(fault).__name__}{f' ({code})' if isinstance(code, str) else ''} at {came or 'an unknown place'}")
        fault = fault.__cause__ or fault.__context__
    print(f"engine crash: {what}: " + "; after ".join(faults), file=sys.stderr, flush=True)
