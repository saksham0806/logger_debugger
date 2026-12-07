"""Zero-dependency single-file Python helper for the ldbg local debugger."""

from __future__ import annotations

import atexit
import contextvars
import datetime
import functools
import inspect
import json
import logging
import math
import os
import queue
import re
import subprocess
import sys
import threading
import time
import traceback
import urllib.request
import uuid
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Callable

__all__ = [
    "init",
    "step",
    "log",
    "error",
    "flush",
    "asgi_middleware",
    "sanitize_value",
]

_DEFAULT_PORT = "4319"
_MAX_QUEUE_SIZE = 1000
_BATCH_MAX_ITEMS = 25
_BATCH_WINDOW_SEC = 0.1
_HTTP_TIMEOUT_SEC = 0.3
_GIT_TIMEOUT_SEC = 0.5

_MAX_STRING_CHARS = 262_144
_MAX_ARRAY_ITEMS = 50
_MAX_DEPTH = 8
_VECTOR_THRESHOLD = 32
_VECTOR_SAMPLE_LEN = 6

_THIS_FILE = os.path.abspath(__file__)

_SECRET_KEY_CORE_RE = re.compile(
    r"authorization|cookie|set[-_]?cookie|api[-_]?key|apikey|secret|password|credential",
    re.IGNORECASE,
)
_CAMEL_SPLIT_RE = re.compile(r"([a-z0-9])([A-Z])")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
_TOKEN_METRIC_WORDS = frozenset(
    {
        "count",
        "counts",
        "limit",
        "limits",
        "usage",
        "rate",
        "budget",
        "length",
        "speed",
        "prompt",
        "completion",
        "max",
        "input",
        "output",
        "total",
        "cached",
    }
)

_BEARER_RE = re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]+", re.IGNORECASE)
_SK_TOKEN_RE = re.compile(r"\bsk-[A-Za-z0-9_-]{8,}")

_TRACEPARENT_RE = re.compile(
    r"^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$",
    re.IGNORECASE,
)
_HEX32_RE = re.compile(r"^[0-9a-f]{32}$", re.IGNORECASE)

_LEVEL_MAP = {
    "debug": "debug",
    "info": "info",
    "warn": "warn",
    "warning": "warn",
    "error": "error",
    "err": "error",
    "fatal": "error",
    "critical": "error",
}

_trace_var: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "ldbg_trace_id", default=None
)
_span_var: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "ldbg_span_id", default=None
)


def _new_trace_id() -> str:
    return uuid.uuid4().hex


def _new_span_id() -> str:
    val = os.urandom(8).hex()
    return val if val != "0" * 16 else "0000000000000001"


def _now_ms() -> int:
    return int(time.time() * 1000)


def _safe_str(val: Any) -> str:
    try:
        return str(val)
    except Exception:
        return f"<{type(val).__name__}>"


def _is_sensitive_key(key: str) -> bool:
    if _SECRET_KEY_CORE_RE.search(key):
        return True
    normalized = _CAMEL_SPLIT_RE.sub(r"\1_\2", key).lower()
    words = [w for w in _NON_ALNUM_RE.split(normalized) if w]
    word_set = set(words)
    if ("token" in word_set or "tokens" in word_set) and not (
        word_set & _TOKEN_METRIC_WORDS
    ):
        return True
    return False


def _redact_text(text: str) -> str:
    text = _BEARER_RE.sub("Bearer [REDACTED]", text)
    return _SK_TOKEN_RE.sub("[REDACTED]", text)


def _sanitize_string(text: str, max_chars: int = _MAX_STRING_CHARS) -> str:
    redacted = _redact_text(text)
    if len(redacted) <= max_chars:
        return redacted
    omitted = len(redacted) - max_chars
    return f"{redacted[:max_chars]} [truncated {omitted} chars]"


def _format_float(val: float) -> float | str:
    if math.isnan(val):
        return "NaN"
    if math.isinf(val):
        return "Infinity" if val > 0 else "-Infinity"
    return val


def _unwrap_scalar(val: Any) -> Any:
    if hasattr(val, "item") and callable(val.item):
        try:
            val = val.item()
        except Exception:
            return None
    if isinstance(val, bool):
        return val
    if isinstance(val, int):
        return val
    if isinstance(val, float):
        return _format_float(val)
    return None


def _is_numeric_vector(seq: list[Any] | tuple[Any, ...]) -> bool:
    if len(seq) <= _VECTOR_THRESHOLD:
        return False
    return all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in seq)


def _summarize_vector(seq: list[Any] | tuple[Any, ...]) -> dict[str, Any]:
    min_val: float | int | None = None
    max_val: float | int | None = None
    for x in seq:
        if isinstance(x, float) and not math.isfinite(x):
            continue
        if min_val is None or x < min_val:
            min_val = x
        if max_val is None or x > max_val:
            max_val = x

    sample: list[Any] = []
    for x in seq[:_VECTOR_SAMPLE_LEN]:
        if isinstance(x, float):
            sample.append(_format_float(x))
        else:
            sample.append(x)

    return {
        "__ldbg": "vector",
        "len": len(seq),
        "min": min_val,
        "max": max_val,
        "sample": sample,
    }


def _cap_sequence(items: list[Any], total_len: int, max_items: int) -> list[Any]:
    if total_len > max_items:
        items.append(f"... (+{total_len - max_items} more)")
    return items


def _extract_tensor_sample(val: Any) -> list[Any]:
    raw_items: list[Any] = []

    def _collect(node: Any) -> None:
        if len(raw_items) >= _VECTOR_SAMPLE_LEN:
            return
        if isinstance(node, (list, tuple)):
            for child in node:
                _collect(child)
                if len(raw_items) >= _VECTOR_SAMPLE_LEN:
                    return
        else:
            raw_items.append(node)

    try:
        flat_fn = getattr(val, "flatten", None)
        if callable(flat_fn):
            flat = flat_fn()
            try:
                head = flat[:_VECTOR_SAMPLE_LEN]
            except Exception:
                head = flat
            tolist_fn = getattr(head, "tolist", None)
            if callable(tolist_fn):
                head = tolist_fn()
            if isinstance(head, (list, tuple)):
                _collect(head)
            else:
                try:
                    for item in head:
                        _collect(item)
                        if len(raw_items) >= _VECTOR_SAMPLE_LEN:
                            break
                except TypeError:
                    _collect(head)
            return [
                s for s in (_unwrap_scalar(x) for x in raw_items) if s is not None
            ]
    except Exception:
        raw_items.clear()

    try:
        tolist_fn = getattr(val, "tolist", None)
        if callable(tolist_fn):
            _collect(tolist_fn())
            return [
                s for s in (_unwrap_scalar(x) for x in raw_items) if s is not None
            ]
    except Exception:
        raw_items.clear()

    return []


def _summarize_dataframe(
    val: Any, walk_fn: Callable[[Any, int], Any], depth: int
) -> dict[str, Any] | None:
    try:
        shape = getattr(val, "shape", None)
        columns = getattr(val, "columns", None)
        if shape is None or columns is None:
            return None
        try:
            shape_list = [int(x) for x in shape]
        except Exception:
            shape_list = []

        cols_out: list[Any] = []
        total_cols = 0
        try:
            raw_cols = list(columns)
            total_cols = len(raw_cols)
            for col in raw_cols[:_MAX_ARRAY_ITEMS]:
                cols_out.append(walk_fn(col, depth + 1))
            _cap_sequence(cols_out, total_cols, _MAX_ARRAY_ITEMS)
        except Exception:
            cols_out = []

        return {
            "__ldbg": "dataframe",
            "shape": shape_list,
            "columns": cols_out,
        }
    except Exception:
        return None


def _summarize_tensor(val: Any) -> dict[str, Any] | None:
    try:
        shape = getattr(val, "shape", None)
        dtype = getattr(val, "dtype", None)
        if shape is None or dtype is None:
            return None
        try:
            shape_list = [int(x) for x in shape]
        except Exception:
            shape_list = []
        dtype_str = str(dtype)

        is_empty = len(shape_list) > 0 and any(dim <= 0 for dim in shape_list)
        min_val: Any = None
        max_val: Any = None
        sample: list[Any] = []

        if not is_empty:
            for attr_name in ("min", "max"):
                try:
                    attr = getattr(val, attr_name, None)
                    res = attr() if callable(attr) else attr
                    scalar = _unwrap_scalar(res)
                    if attr_name == "min":
                        min_val = scalar
                    else:
                        max_val = scalar
                except Exception:
                    pass
            sample = _extract_tensor_sample(val)

        return {
            "__ldbg": "tensor",
            "shape": shape_list,
            "dtype": dtype_str,
            "min": min_val,
            "max": max_val,
            "sample": sample,
        }
    except Exception:
        return None


def _format_exception_dict(
    exc: BaseException,
    walk_fn: Callable[[Any, int], Any],
    depth: int,
    max_string_chars: int,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "name": type(exc).__name__,
        "message": _sanitize_string(_safe_str(exc), max_string_chars),
    }
    if exc.__traceback__ is not None:
        try:
            tb_text = "".join(
                traceback.format_exception(type(exc), exc, exc.__traceback__)
            )
            out["stack"] = _sanitize_string(tb_text, max_string_chars)
        except Exception:
            pass
    cause = exc.__cause__ if exc.__cause__ is not None else exc.__context__
    if cause is not None and not exc.__suppress_context__:
        out["cause"] = walk_fn(cause, depth + 1)
    return out


def sanitize_value(
    value: Any,
    *,
    max_string_chars: int = _MAX_STRING_CHARS,
    max_array_items: int = _MAX_ARRAY_ITEMS,
    max_depth: int = _MAX_DEPTH,
) -> Any:
    """Recursively sanitize values for safe, bounded JSON serialization."""
    seen: set[int] = set()

    def walk(val: Any, depth: int) -> Any:
        if val is None or isinstance(val, bool):
            return val
        if isinstance(val, int):
            return val
        if isinstance(val, float):
            return _format_float(val)
        if isinstance(val, str):
            return _sanitize_string(val, max_string_chars)
        if isinstance(val, (bytes, bytearray, memoryview)):
            return f"<bytes len={len(val)}>"
        if isinstance(val, (datetime.datetime, datetime.date)):
            return val.isoformat()

        obj_id = id(val)
        if obj_id in seen:
            return "[Circular]"
        if depth > max_depth:
            return "[MaxDepth]"

        seen.add(obj_id)
        try:
            if isinstance(val, (list, tuple)):
                if _is_numeric_vector(val):
                    return _summarize_vector(val)
                items = [walk(item, depth + 1) for item in val[:max_array_items]]
                return _cap_sequence(items, len(val), max_array_items)

            if isinstance(val, (set, frozenset)):
                items = []
                for idx, item in enumerate(val):
                    if idx >= max_array_items:
                        break
                    items.append(walk(item, depth + 1))
                return _cap_sequence(items, len(val), max_array_items)

            if isinstance(val, Mapping):
                out: dict[str, Any] = {}
                try:
                    items = list(val.items())
                except Exception:
                    return "[Unserializable]"
                for k, v in items:
                    key = _safe_str(k)
                    out[key] = (
                        "[REDACTED]"
                        if _is_sensitive_key(key)
                        else walk(v, depth + 1)
                    )
                return out

            if isinstance(val, BaseException):
                return _format_exception_dict(val, walk, depth, max_string_chars)

            df_summary = _summarize_dataframe(val, walk, depth)
            if df_summary is not None:
                return df_summary

            tensor_summary = _summarize_tensor(val)
            if tensor_summary is not None:
                return tensor_summary

            try:
                text = repr(val)
            except Exception:
                text = f"<{type(val).__name__}>"
            return _sanitize_string(text, max_string_chars)
        finally:
            seen.discard(obj_id)

    return walk(value, 0)


def _run_git(args: list[str], cwd: str) -> str | None:
    try:
        res = subprocess.run(
            ["git", *args],
            cwd=cwd,
            timeout=_GIT_TIMEOUT_SEC,
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode != 0:
            return None
        return res.stdout
    except Exception:
        return None


def _detect_project_context(
    cwd: str, explicit_project: str | None = None
) -> tuple[str, str, str | None, str | None, bool]:
    top_raw = _run_git(["rev-parse", "--show-toplevel"], cwd)
    top_level = top_raw.strip() if top_raw else ""

    if not top_level:
        try:
            root_dir = os.path.realpath(os.path.abspath(cwd))
        except Exception:
            root_dir = os.path.abspath(cwd)
        proj = (
            explicit_project.strip()
            if explicit_project and explicit_project.strip()
            else (os.path.basename(root_dir) or "default")
        )
        return proj, root_dir, None, None, False

    branch_raw = _run_git(["rev-parse", "--abbrev-ref", "HEAD"], cwd)
    commit_raw = _run_git(["rev-parse", "--short", "HEAD"], cwd)
    status_raw = _run_git(["status", "--porcelain"], cwd)

    git_branch = branch_raw.strip() or None if branch_raw else None
    git_commit = commit_raw.strip() or None if commit_raw else None
    git_dirty = bool(status_raw and status_raw.strip())

    proj = (
        explicit_project.strip()
        if explicit_project and explicit_project.strip()
        else (os.path.basename(top_level) or "default")
    )
    return proj, top_level, git_branch, git_commit, git_dirty


def _resolve_url(explicit_url: str | None) -> str:
    if explicit_url and explicit_url.strip():
        return explicit_url.strip().rstrip("/")
    env_url = os.environ.get("LDBG_URL", "").strip()
    if env_url:
        return env_url.rstrip("/")
    port = os.environ.get("LDBG_PORT", "").strip() or _DEFAULT_PORT
    return f"http://127.0.0.1:{port}"


def _caller_location(skip: int = 1) -> tuple[str | None, int | None]:
    try:
        frame = sys._getframe(skip)
    except Exception:
        return None, None
    while frame is not None:
        filename = os.path.abspath(frame.f_code.co_filename)
        if filename != _THIS_FILE:
            return frame.f_code.co_filename, frame.f_lineno
        frame = frame.f_back
    return None, None


def _traceback_location(exc: BaseException) -> tuple[str | None, int | None]:
    tb = exc.__traceback__
    last_loc: tuple[str | None, int | None] = (None, None)
    while tb is not None:
        code = tb.tb_frame.f_code
        last_loc = (code.co_filename, tb.tb_lineno)
        tb = tb.tb_next
    return last_loc


def _normalize_level(level: str) -> str:
    return _LEVEL_MAP.get(str(level).strip().lower(), "info")


class _TransportWorker:
    def __init__(self, ingest_url: str) -> None:
        self.ingest_url = ingest_url
        self._queue: queue.Queue[tuple[str, Any]] = queue.Queue(maxsize=_MAX_QUEUE_SIZE)
        self._stop_event = threading.Event()
        self._flush_wake = threading.Event()
        self._pending_lock = threading.Lock()
        self._pending_flushes: list[threading.Event] = []
        self._thread = threading.Thread(
            target=self._run, name="ldbg-transport", daemon=True
        )
        self._thread.start()

    def enqueue(self, kind: str, record: dict[str, Any]) -> None:
        if self._stop_event.is_set():
            return
        try:
            self._queue.put_nowait((kind, record))
        except queue.Full:
            pass

    def flush(self, timeout: float = 1.0) -> None:
        done = threading.Event()
        try:
            self._queue.put_nowait(("_flush", done))
        except queue.Full:
            with self._pending_lock:
                self._pending_flushes.append(done)
        self._flush_wake.set()
        done.wait(timeout=max(0.0, timeout))

    def close(self, timeout: float = 0.2) -> None:
        self.flush(timeout=timeout)
        self._stop_event.set()
        self._flush_wake.set()

    def _signal_flushes(self, events: list[threading.Event]) -> None:
        with self._pending_lock:
            if self._pending_flushes:
                events.extend(self._pending_flushes)
                self._pending_flushes.clear()
        for ev in events:
            ev.set()

    def _send_batch(self, items: list[tuple[str, dict[str, Any]]]) -> None:
        if not items:
            return
        payload: dict[str, Any] = {}
        spans: list[dict[str, Any]] = []
        events: list[dict[str, Any]] = []
        for kind, record in items:
            if kind == "run":
                payload["run"] = record
            elif kind == "span":
                spans.append(record)
            elif kind == "event":
                events.append(record)
        if spans:
            payload["spans"] = spans
        if events:
            payload["events"] = events
        if not payload:
            return
        try:
            body = json.dumps(payload, allow_nan=False).encode("utf-8")
            req = urllib.request.Request(
                self.ingest_url,
                data=body,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=_HTTP_TIMEOUT_SEC):
                pass
        except Exception:
            pass

    def _run(self) -> None:
        while not (self._stop_event.is_set() and self._queue.empty()):
            flush_events: list[threading.Event] = []
            try:
                first_kind, first_val = self._queue.get(timeout=_BATCH_WINDOW_SEC)
            except queue.Empty:
                if self._queue.empty():
                    self._flush_wake.clear()
                    self._signal_flushes(flush_events)
                continue

            batch: list[tuple[str, dict[str, Any]]] = []
            if first_kind == "_flush":
                flush_events.append(first_val)
            else:
                batch.append((first_kind, first_val))

            deadline = time.monotonic() + _BATCH_WINDOW_SEC
            while len(batch) < _BATCH_MAX_ITEMS and not flush_events:
                if self._flush_wake.is_set():
                    try:
                        kind, val = self._queue.get_nowait()
                    except queue.Empty:
                        break
                else:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    try:
                        kind, val = self._queue.get(timeout=remaining)
                    except queue.Empty:
                        break
                if kind == "_flush":
                    flush_events.append(val)
                    break
                batch.append((kind, val))

            self._send_batch(batch)

            if self._queue.empty():
                self._flush_wake.clear()
                self._signal_flushes(flush_events)
            elif flush_events:
                self._signal_flushes(flush_events)


class _LdbgLoggingHandler(logging.Handler):
    def __init__(self, client: _LdbgClient) -> None:
        super().__init__(level=logging.NOTSET)
        self._client = client

    def emit(self, record: logging.LogRecord) -> None:
        try:
            if record.name == "ldbg" or record.name.startswith("ldbg."):
                return
            if record.levelno >= logging.ERROR:
                level = "error"
            elif record.levelno >= logging.WARNING:
                level = "warn"
            elif record.levelno >= logging.INFO:
                level = "info"
            else:
                level = "debug"

            data: dict[str, Any] = {
                "logger": record.name,
                "levelName": record.levelname,
            }
            if record.exc_info and record.exc_info[1] is not None:
                data["exc"] = record.exc_info[1]

            self._client.emit_event(
                level=level,
                source="sdk",
                message=record.getMessage(),
                source_file=record.pathname,
                source_line=record.lineno,
                data=data,
            )
        except Exception:
            pass


class _LdbgClient:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._initialized = False
        self._worker: _TransportWorker | None = None
        self._run_id: str = ""
        self._project: str = "default"
        self._capture_exceptions = True
        self._capture_logging = False
        self._orig_excepthook: Any = None
        self._excepthook_installed = False
        self._log_handler: _LdbgLoggingHandler | None = None
        self._atexit_registered = False

    def configure(
        self,
        project: str | None = None,
        url: str | None = None,
        capture_exceptions: bool = True,
        capture_logging: bool = False,
    ) -> None:
        with self._lock:
            self._configure_locked(
                project=project,
                url=url,
                capture_exceptions=capture_exceptions,
                capture_logging=capture_logging,
            )

    def _configure_locked(
        self,
        project: str | None = None,
        url: str | None = None,
        capture_exceptions: bool = True,
        capture_logging: bool = False,
    ) -> None:
        if self._worker is not None:
            self._worker.close(timeout=0.2)

        base_url = _resolve_url(url)
        ingest_url = f"{base_url}/v1/ingest"

        env_project = os.environ.get("LDBG_PROJECT", "").strip() or None
        explicit_project = (
            project.strip() if project and project.strip() else env_project
        )
        cwd = os.getcwd()
        resolved_project, root_dir, git_branch, git_commit, git_dirty = (
            _detect_project_context(cwd, explicit_project)
        )

        env_run_id = os.environ.get("LDBG_RUN_ID", "").strip()
        run_id = env_run_id if env_run_id else str(uuid.uuid4())

        self._run_id = run_id
        self._project = resolved_project
        self._capture_exceptions = capture_exceptions
        self._capture_logging = capture_logging
        self._worker = _TransportWorker(ingest_url)

        self._worker.enqueue(
            "run",
            {
                "id": run_id,
                "project": resolved_project,
                "rootDir": root_dir,
                "gitBranch": git_branch,
                "gitCommit": git_commit,
                "gitDirty": git_dirty,
                "runtime": "python",
                "startedAt": _now_ms(),
            },
        )

        self._sync_hooks_locked()

        if not self._atexit_registered:
            atexit.register(flush)
            self._atexit_registered = True

        self._initialized = True

    def ensure_initialized(self) -> None:
        if self._initialized:
            return
        with self._lock:
            if not self._initialized:
                self._configure_locked()

    def _sync_hooks_locked(self) -> None:
        if self._capture_exceptions and not self._excepthook_installed:
            self._orig_excepthook = sys.excepthook
            client = self

            def _ldbg_excepthook(
                exc_type: type[BaseException],
                exc_val: BaseException,
                exc_tb: Any,
            ) -> None:
                try:
                    if client._capture_exceptions:
                        src_file, src_line = _traceback_location(exc_val)
                        msg = (
                            f"{exc_type.__name__}: {exc_val}"
                            if str(exc_val)
                            else exc_type.__name__
                        )
                        client.emit_event(
                            level="error",
                            source="unhandled_error",
                            message=msg,
                            source_file=src_file,
                            source_line=src_line,
                            data={"error": exc_val},
                        )
                        client.flush(timeout=0.5)
                except Exception:
                    pass
                if client._orig_excepthook is not None:
                    client._orig_excepthook(exc_type, exc_val, exc_tb)

            sys.excepthook = _ldbg_excepthook
            self._excepthook_installed = True

        root_logger = logging.getLogger()
        if self._capture_logging:
            if self._log_handler is None:
                self._log_handler = _LdbgLoggingHandler(self)
            if self._log_handler not in root_logger.handlers:
                root_logger.addHandler(self._log_handler)
        elif self._log_handler is not None:
            try:
                root_logger.removeHandler(self._log_handler)
            except ValueError:
                pass

    def emit_span(self, span: dict[str, Any]) -> None:
        self.ensure_initialized()
        worker = self._worker
        if worker is not None:
            worker.enqueue("span", span)

    def emit_event(
        self,
        *,
        level: str,
        source: str,
        message: str,
        source_file: str | None = None,
        source_line: int | None = None,
        data: Any = None,
    ) -> None:
        self.ensure_initialized()
        event: dict[str, Any] = {
            "runId": self._run_id,
            "traceId": _trace_var.get(),
            "spanId": _span_var.get(),
            "project": self._project,
            "level": _normalize_level(level),
            "source": source,
            "message": _sanitize_string(_safe_str(message)),
            "createdAt": _now_ms(),
        }
        if source_file is not None:
            event["sourceFile"] = source_file
        if source_line is not None:
            event["sourceLine"] = source_line
        if data is not None:
            event["data"] = sanitize_value(data)
        worker = self._worker
        if worker is not None:
            worker.enqueue("event", event)

    def flush(self, timeout: float = 1.0) -> None:
        worker = self._worker
        if worker is not None:
            worker.flush(timeout=timeout)


_client = _LdbgClient()


class StepHandle:
    """Handle for an active ldbg step span."""

    def __init__(
        self,
        *,
        name: str,
        kind: str,
        input_val: Any,
        source_file: str | None,
        source_line: int | None,
        explicit_trace_id: str | None = None,
        explicit_parent_span_id: str | None = None,
    ) -> None:
        _client.ensure_initialized()
        parent_trace = _trace_var.get()
        parent_span = _span_var.get()

        if explicit_trace_id is not None:
            self.trace_id = explicit_trace_id
            self.parent_span_id = explicit_parent_span_id
        elif parent_trace is not None:
            self.trace_id = parent_trace
            self.parent_span_id = parent_span
        else:
            self.trace_id = _new_trace_id()
            self.parent_span_id = None

        self.span_id = _new_span_id()
        self._name = _safe_str(name)
        self._kind = _safe_str(kind)
        self._input = sanitize_value(input_val) if input_val is not None else None
        self._output: Any = None
        self._has_output = False
        self._meta: dict[str, Any] | None = None
        self._source_file = source_file
        self._source_line = source_line
        self._started_at_ms = _now_ms()
        self._start_ns = time.monotonic_ns()
        self._trace_token: contextvars.Token[str | None] | None = None
        self._span_token: contextvars.Token[str | None] | None = None
        self._closed = False

    def activate(self) -> StepHandle:
        self._trace_token = _trace_var.set(self.trace_id)
        self._span_token = _span_var.set(self.span_id)
        return self

    def set_output(self, val: Any) -> None:
        self._output = sanitize_value(val)
        self._has_output = True

    def set_meta(self, data: Mapping[str, Any] | dict[str, Any]) -> None:
        if not isinstance(data, Mapping):
            return
        sanitized = sanitize_value(data)
        if isinstance(sanitized, dict):
            if self._meta is None:
                self._meta = sanitized
            else:
                self._meta.update(sanitized)

    def finish(self, exc: BaseException | None = None) -> None:
        if self._closed:
            return
        self._closed = True
        duration_ms = max(
            0, int(round((time.monotonic_ns() - self._start_ns) / 1_000_000))
        )

        try:
            span: dict[str, Any] = {
                "spanId": self.span_id,
                "traceId": self.trace_id,
                "parentSpanId": self.parent_span_id,
                "runId": _client._run_id,
                "project": _client._project,
                "kind": self._kind,
                "name": _sanitize_string(self._name),
                "status": "error" if exc is not None else "ok",
                "startedAt": self._started_at_ms,
                "durationMs": duration_ms,
            }
            if self._source_file is not None:
                span["sourceFile"] = self._source_file
            if self._source_line is not None:
                span["sourceLine"] = self._source_line
            if self._input is not None:
                span["input"] = self._input
            if self._has_output:
                span["output"] = self._output
            if self._meta is not None:
                span["meta"] = self._meta
            if exc is not None:
                span["error"] = sanitize_value(exc)
            _client.emit_span(span)
        except Exception:
            pass
        finally:
            try:
                if self._span_token is not None:
                    _span_var.reset(self._span_token)
            finally:
                if self._trace_token is not None:
                    _trace_var.reset(self._trace_token)


class _StepContext:
    def __init__(self, name: str, kind: str = "fn", input_val: Any = None) -> None:
        self._name = name
        self._kind = kind
        self._input_val = input_val
        self._active_stack: contextvars.ContextVar[tuple[StepHandle, ...]] = (
            contextvars.ContextVar("ldbg_step_stack", default=())
        )
        self._stack_tokens: contextvars.ContextVar[
            tuple[contextvars.Token[tuple[StepHandle, ...]], ...]
        ] = contextvars.ContextVar("ldbg_step_tokens", default=())

    def _enter_with_location(
        self, source_file: str | None, source_line: int | None
    ) -> StepHandle:
        handle = StepHandle(
            name=self._name,
            kind=self._kind,
            input_val=self._input_val,
            source_file=source_file,
            source_line=source_line,
        )
        handle.activate()
        tok = self._active_stack.set((*self._active_stack.get(), handle))
        self._stack_tokens.set((*self._stack_tokens.get(), tok))
        return handle

    def __enter__(self) -> StepHandle:
        src_file, src_line = _caller_location(2)
        return self._enter_with_location(src_file, src_line)

    def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> bool:
        stack = self._active_stack.get()
        tokens = self._stack_tokens.get()
        try:
            if stack:
                handle = stack[-1]
                try:
                    handle.finish(exc_val)
                except Exception:
                    pass
        finally:
            if tokens:
                try:
                    self._active_stack.reset(tokens[-1])
                finally:
                    self._stack_tokens.set(tokens[:-1])
        return False

    async def __aenter__(self) -> StepHandle:
        src_file, src_line = _caller_location(2)
        return self._enter_with_location(src_file, src_line)

    async def __aexit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> bool:
        return self.__exit__(exc_type, exc_val, exc_tb)

    def __call__(self, fn: Callable[..., Any]) -> Callable[..., Any]:
        try:
            unwrapped = inspect.unwrap(fn)
            src_file = unwrapped.__code__.co_filename
            src_line = unwrapped.__code__.co_firstlineno
        except Exception:
            src_file, src_line = None, None

        if inspect.iscoroutinefunction(fn):

            @functools.wraps(fn)
            async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
                handle: StepHandle | None = None
                try:
                    handle = StepHandle(
                        name=self._name,
                        kind=self._kind,
                        input_val=self._input_val,
                        source_file=src_file,
                        source_line=src_line,
                    ).activate()
                except Exception:
                    handle = None

                try:
                    result = await fn(*args, **kwargs)
                except BaseException as exc:
                    if handle is not None:
                        try:
                            handle.finish(exc)
                        except Exception:
                            pass
                    raise

                if handle is not None:
                    try:
                        if result is not None and not handle._has_output:
                            handle.set_output(result)
                    except Exception:
                        pass
                    try:
                        handle.finish()
                    except Exception:
                        pass
                return result

            return async_wrapper

        @functools.wraps(fn)
        def sync_wrapper(*args: Any, **kwargs: Any) -> Any:
            handle: StepHandle | None = None
            try:
                handle = StepHandle(
                    name=self._name,
                    kind=self._kind,
                    input_val=self._input_val,
                    source_file=src_file,
                    source_line=src_line,
                ).activate()
            except Exception:
                handle = None

            try:
                result = fn(*args, **kwargs)
            except BaseException as exc:
                if handle is not None:
                    try:
                        handle.finish(exc)
                    except Exception:
                        pass
                raise

            if handle is not None:
                try:
                    if result is not None and not handle._has_output:
                        handle.set_output(result)
                except Exception:
                    pass
                try:
                    handle.finish()
                except Exception:
                    pass
            return result

        return sync_wrapper


def init(
    project: str | None = None,
    url: str | None = None,
    capture_exceptions: bool = True,
    capture_logging: bool = False,
) -> None:
    """Initialize or reconfigure the ldbg Python client."""
    _client.configure(
        project=project,
        url=url,
        capture_exceptions=capture_exceptions,
        capture_logging=capture_logging,
    )


def step(
    name: str | Callable[..., Any],
    kind: str = "fn",
    input: Any = None,  # noqa: A002
) -> Any:
    """Create a step decorator (sync/async) or context manager (sync/async)."""
    if callable(name):
        fn = name
        return _StepContext(fn.__name__, kind=kind, input_val=input)(fn)
    return _StepContext(str(name), kind=kind, input_val=input)


def log(msg: Any, level: str = "info", **data: Any) -> None:
    """Emit a structured log event attached to the active trace/span."""
    src_file, src_line = _caller_location(2)
    _client.emit_event(
        level=level,
        source="sdk",
        message=_safe_str(msg),
        source_file=src_file,
        source_line=src_line,
        data=data if data else None,
    )


def error(err_or_msg: BaseException | str, **data: Any) -> None:
    """Emit an error event attached to the active trace/span."""
    payload: dict[str, Any] = dict(data) if data else {}
    if isinstance(err_or_msg, BaseException):
        src_file, src_line = _traceback_location(err_or_msg)
        if src_file is None:
            src_file, src_line = _caller_location(2)
        err_text = _safe_str(err_or_msg)
        msg = (
            f"{type(err_or_msg).__name__}: {err_text}"
            if err_text
            else type(err_or_msg).__name__
        )
        payload["error"] = err_or_msg
    else:
        src_file, src_line = _caller_location(2)
        msg = _safe_str(err_or_msg)

    _client.emit_event(
        level="error",
        source="sdk",
        message=msg,
        source_file=src_file,
        source_line=src_line,
        data=payload if payload else None,
    )


def flush(timeout: float = 1.0) -> None:
    """Flush queued runs, spans, and events to the collector."""
    _client.flush(timeout=timeout)


def _extract_asgi_trace_context(
    scope: Mapping[str, Any],
) -> tuple[str, str | None]:
    headers_map: dict[str, str] = {}
    for raw_pair in scope.get("headers") or ():
        try:
            k_raw, v_raw = raw_pair
            k = (
                k_raw.decode("latin-1")
                if isinstance(k_raw, (bytes, bytearray))
                else str(k_raw)
            ).lower()
            v = (
                v_raw.decode("latin-1")
                if isinstance(v_raw, (bytes, bytearray))
                else str(v_raw)
            ).strip()
            headers_map[k] = v
        except Exception:
            continue

    traceparent = headers_map.get("traceparent", "")
    if traceparent:
        m = _TRACEPARENT_RE.match(traceparent)
        if m:
            ver, tid, pid, _flags = m.groups()
            tid_l = tid.lower()
            pid_l = pid.lower()
            if ver.lower() != "ff" and tid_l != "0" * 32 and pid_l != "0" * 16:
                return tid_l, pid_l

    x_trace = headers_map.get("x-ldbg-trace-id", "")
    if x_trace and _HEX32_RE.match(x_trace):
        tid_l = x_trace.lower()
        if tid_l != "0" * 32:
            return tid_l, None

    return _new_trace_id(), None


def asgi_middleware(app: Callable[..., Any]) -> Callable[..., Any]:
    """Wrap an ASGI 3.0 application to propagate trace context and record HTTP spans."""

    async def middleware(
        scope: dict[str, Any], receive: Any, send: Any
    ) -> Any:
        if scope.get("type") != "http":
            return await app(scope, receive, send)

        trace_id, parent_span_id = _extract_asgi_trace_context(scope)
        method = str(scope.get("method") or "GET").upper()
        path = str(scope.get("path") or "/")

        handle = StepHandle(
            name=f"{method} {path}",
            kind="http",
            input_val=None,
            source_file=None,
            source_line=None,
            explicit_trace_id=trace_id,
            explicit_parent_span_id=parent_span_id,
        ).activate()

        status_code: int | None = None

        async def send_wrapper(message: dict[str, Any]) -> Any:
            nonlocal status_code
            if message.get("type") == "http.response.start":
                raw_status = message.get("status")
                if isinstance(raw_status, int):
                    status_code = raw_status
            return await send(message)

        try:
            result = await app(scope, receive, send_wrapper)
        except BaseException as exc:
            try:
                meta = {"method": method, "path": path}
                if status_code is not None:
                    meta["statusCode"] = status_code
                handle.set_meta(meta)
                handle.finish(exc)
            except Exception:
                pass
            raise

        try:
            meta = {"method": method, "path": path}
            if status_code is not None:
                meta["statusCode"] = status_code
            handle.set_meta(meta)
            if status_code is not None and status_code >= 500:
                handle.finish(RuntimeError(f"HTTP {status_code}"))
            else:
                handle.finish()
        except Exception:
            pass
        return result

    return middleware
