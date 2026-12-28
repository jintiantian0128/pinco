"""Bounded anonymous diagnostics for the direct job-search HTTP route."""
import asyncio
from contextvars import ContextVar
import json
import time
import uuid

from fastapi import HTTPException
from fastapi.responses import PlainTextResponse

ROUTE = "/api/v1/jobs/search"
TRACE_HEADER = "X-Pinco-Search-Trace"
STAGES = ("entry", "market_index", "profile", "local_filter", "public_sources", "return")
ERRORS = {"TimeoutError", "ConnectionError", "ConnectionResetError", "OperationalError", "InterfaceError",
          "DatabaseError", "OSError", "RuntimeError", "ValueError", "TypeError", "ValidationError",
          "ResponseValidationError", "HTTPException", "CancelledError"}
STATUSES = {"source_linked_candidates", "sources_unavailable", "partial_no_qualified_candidates", "no_qualified_candidates"}
_active = ContextVar("job_search_diagnostics", default=None)


def error_class(error):
    label = type(error).__name__
    return label if label in ERRORS else "OtherError"


def emit(payload):
    # These payloads are assembled from fixed fields only. No requests,
    # responses, exception messages or user data are serialized.
    try:
        print(json.dumps(payload, ensure_ascii=True, separators=(",", ":")), flush=True)
    except Exception:
        pass  # A diagnostic output failure must not fail the user's request.


class SearchTrace:
    def __init__(self):
        self.id = uuid.uuid4().hex
        self.start = self.since = time.perf_counter()
        self.stage = "entry"
        self.times = {stage: 0.0 for stage in STAGES}
        self.sources = {"attempted": 0, "succeeded": 0, "failed": 0}
        self.source_errors = {}
        self.source_status = None

    def move(self, name):
        if name not in STAGES:
            return
        now = time.perf_counter()
        self.times[self.stage] += (now - self.since) * 1000
        self.since = now
        self.stage = name

    def finish(self, status, reason):
        self.move(self.stage)
        emit({"event": "job_search_end", "route": ROUTE, "trace_id": self.id, "stage": self.stage,
              "http_status": status, "error_class": reason, "elapsed_ms": round((time.perf_counter() - self.start) * 1000, 1),
              "stage_ms": {k: round(v, 1) for k, v in self.times.items()}, "sources": self.sources,
              "source_status": self.source_status, "source_errors": self.source_errors})


def stage(name):
    trace = _active.get()
    if trace is not None:
        trace.move(name)


def sources_started(count):
    trace = _active.get()
    if trace is not None:
        trace.sources = {"attempted": count, "succeeded": None, "failed": None}


def sources_finished(rows):
    trace = _active.get()
    if trace is None:
        return
    external = [p for p in rows if p.get("provider") != "daily_index"]
    trace.sources = {"attempted": len(external), "succeeded": sum(p.get("ok") is True for p in external),
                     "failed": sum(p.get("ok") is not True for p in external)}


def source_error(error):
    trace = _active.get()
    if trace is not None:
        label = error_class(error)
        trace.source_errors[label] = trace.source_errors.get(label, 0) + 1


def source_status(value):
    trace = _active.get()
    if trace is not None and value in STATUSES:
        trace.source_status = value


async def middleware(request, call_next):
    if request.method != "POST" or request.url.path != ROUTE:
        return await call_next(request)
    trace = SearchTrace()
    token = _active.set(trace)
    status = reason = None
    emit({"event": "job_search_start", "route": ROUTE, "trace_id": trace.id})
    try:
        response = await call_next(request)
        status = response.status_code
        response.headers[TRACE_HEADER] = trace.id
        return response
    except asyncio.CancelledError:
        reason = "CancelledError"
        raise
    except HTTPException as error:
        # Preserve explicit framework error handling if an exception escapes.
        status = error.status_code
        reason = error_class(error)
        raise
    except Exception as error:
        status = 500
        reason = error_class(error)
        # Match generic server-error semantics without logging exception text.
        return PlainTextResponse("Internal Server Error", status_code=500, headers={TRACE_HEADER: trace.id})
    finally:
        try:
            trace.finish(status, reason)
        finally:
            _active.reset(token)
