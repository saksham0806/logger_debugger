from __future__ import annotations

import asyncio
import json
import logging
import os
import socket
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

PYTHON_HELPER_DIR = Path(__file__).resolve().parents[2] / "helpers" / "python"
if str(PYTHON_HELPER_DIR) not in sys.path:
    sys.path.insert(0, str(PYTHON_HELPER_DIR))

import ldbg  # noqa: E402


class _MockCollector:
    def __init__(self) -> None:
        self.batches: list[dict] = []
        self._lock = threading.Lock()
        parent = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length)
                if self.path == "/v1/ingest":
                    payload = json.loads(raw.decode("utf-8"))
                    with parent._lock:
                        parent.batches.append(payload)
                body = json.dumps({"ok": True, "traceIds": []}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:
                return

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(
            target=self._server.serve_forever, daemon=True
        )
        self._thread.start()

    @property
    def url(self) -> str:
        host, port = self._server.server_address
        return f"http://{host}:{port}"

    def all_runs(self) -> list[dict]:
        with self._lock:
            return [b["run"] for b in self.batches if "run" in b]

    def all_spans(self) -> list[dict]:
        with self._lock:
            out: list[dict] = []
            for b in self.batches:
                out.extend(b.get("spans", []))
            return out

    def all_events(self) -> list[dict]:
        with self._lock:
            out: list[dict] = []
            for b in self.batches:
                out.extend(b.get("events", []))
            return out

    def clear(self) -> None:
        with self._lock:
            self.batches.clear()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()


class _FakeTensor:
    def __init__(self, data: list[float], shape: tuple[int, ...], dtype: str = "float32") -> None:
        self._data = data
        self.shape = shape
        self.dtype = dtype

    def min(self) -> float:
        return min(self._data)

    def max(self) -> float:
        return max(self._data)

    def flatten(self) -> list[float]:
        return list(self._data)


class _BrokenTensor:
    shape = (2, 2)
    dtype = "float16"

    def min(self) -> float:
        raise RuntimeError("device unavailable")

    def max(self) -> float:
        raise RuntimeError("device unavailable")

    def flatten(self) -> list[float]:
        raise RuntimeError("device unavailable")


class _EmptyTensor:
    shape = (0,)
    dtype = "float32"

    def min(self) -> float:
        raise ValueError("empty")

    def max(self) -> float:
        raise ValueError("empty")

    def flatten(self) -> list[float]:
        return []


class _FakeDataFrame:
    def __init__(self, shape: tuple[int, int], columns: list[str]) -> None:
        self.shape = shape
        self.columns = columns


class _ListOnlyTensor:
    shape = (2, 2)
    dtype = "int64"

    def min(self) -> int:
        return 1

    def max(self) -> int:
        return 4

    def tolist(self) -> list[list[int]]:
        return [[1, 2], [3, 4]]


class _CustomObj:
    def __repr__(self) -> str:
        return "<CustomObj value=42>"


class TestLdbgHelper(unittest.TestCase):
    collector: _MockCollector

    @classmethod
    def setUpClass(cls) -> None:
        cls.collector = _MockCollector()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.collector.close()

    def setUp(self) -> None:
        self.collector.clear()

    def tearDown(self) -> None:
        ldbg.flush(0.5)

    def test_nested_sync_and_async_steps_with_source_location_and_handles(self) -> None:
        ldbg.init(project="py-test", url=self.collector.url)

        @ldbg.step("outer_sync", kind="rag", input={"query": "what is ldbg?"})
        def outer_sync() -> str:
            with ldbg.step("inner_llm", kind="llm") as s:
                s.set_output({"answer": "local debugger"})
                s.set_meta(
                    {
                        "prompt_tokens": 120,
                        "completion_tokens": 35,
                        "max_tokens": 512,
                    }
                )
            return "done"

        @ldbg.step("async_root", kind="fn")
        async def async_root() -> list[str]:
            @ldbg.step("branch_a", kind="ml")
            async def branch_a() -> str:
                await asyncio.sleep(0.01)
                return "a"

            async def branch_b() -> str:
                async with ldbg.step("branch_b", kind="fn") as s:
                    await asyncio.sleep(0.01)
                    s.set_output("b")
                return "b"

            return list(await asyncio.gather(branch_a(), branch_b()))

        self.assertEqual(outer_sync(), "done")
        self.assertEqual(asyncio.run(async_root()), ["a", "b"])
        ldbg.flush(1.0)

        runs = self.collector.all_runs()
        self.assertGreaterEqual(len(runs), 1)
        run = runs[0]
        self.assertEqual(run["project"], "py-test")
        self.assertEqual(run["runtime"], "python")
        self.assertIsInstance(run["startedAt"], int)

        spans = {s["name"]: s for s in self.collector.all_spans()}
        self.assertIn("outer_sync", spans)
        self.assertIn("inner_llm", spans)
        self.assertIn("async_root", spans)
        self.assertIn("branch_a", spans)
        self.assertIn("branch_b", spans)

        outer = spans["outer_sync"]
        inner = spans["inner_llm"]
        self.assertRegex(outer["traceId"], r"^[0-9a-f]{32}$")
        self.assertRegex(outer["spanId"], r"^[0-9a-f]{16}$")
        self.assertIsNone(outer.get("parentSpanId"))
        self.assertEqual(inner["traceId"], outer["traceId"])
        self.assertEqual(inner["parentSpanId"], outer["spanId"])
        self.assertEqual(outer["kind"], "rag")
        self.assertEqual(inner["kind"], "llm")
        self.assertEqual(outer["input"], {"query": "what is ldbg?"})
        self.assertEqual(outer["output"], "done")
        self.assertEqual(inner["output"], {"answer": "local debugger"})
        self.assertEqual(
            inner["meta"],
            {"prompt_tokens": 120, "completion_tokens": 35, "max_tokens": 512},
        )
        self.assertTrue(outer["sourceFile"].endswith("test_ldbg.py"))
        self.assertIsInstance(outer["sourceLine"], int)
        self.assertGreater(outer["sourceLine"], 0)
        self.assertTrue(inner["sourceFile"].endswith("test_ldbg.py"))
        self.assertIsInstance(inner["sourceLine"], int)
        self.assertGreater(inner["sourceLine"], 0)

        aroot = spans["async_root"]
        ba = spans["branch_a"]
        bb = spans["branch_b"]
        self.assertNotEqual(aroot["traceId"], outer["traceId"])
        self.assertEqual(ba["traceId"], aroot["traceId"])
        self.assertEqual(bb["traceId"], aroot["traceId"])
        self.assertEqual(ba["parentSpanId"], aroot["spanId"])
        self.assertEqual(bb["parentSpanId"], aroot["spanId"])
        self.assertEqual(bb["output"], "b")

    def test_step_records_exception_and_reraises(self) -> None:
        ldbg.init(project="py-err", url=self.collector.url)

        @ldbg.step("boom_fn")
        def boom() -> None:
            raise ValueError("something broke")

        with self.assertRaises(ValueError):
            boom()
        ldbg.flush(1.0)

        spans = self.collector.all_spans()
        self.assertEqual(len(spans), 1)
        sp = spans[0]
        self.assertEqual(sp["name"], "boom_fn")
        self.assertEqual(sp["status"], "error")
        self.assertGreaterEqual(sp["durationMs"], 0)
        self.assertEqual(sp["error"]["name"], "ValueError")
        self.assertEqual(sp["error"]["message"], "something broke")

    def test_sanitization_tensors_vectors_cycles_special_values_and_secrets(self) -> None:
        ldbg.init(project="py-sanitize", url=self.collector.url)

        circ: dict = {"ok": 1}
        circ["self"] = circ

        deep: dict = {"leaf": "end"}
        for _ in range(12):
            deep = {"child": deep}

        tensor = _FakeTensor([float(i) for i in range(10)], shape=(2, 5), dtype="float32")
        list_tensor = _ListOnlyTensor()
        broken_tensor = _BrokenTensor()
        empty_tensor = _EmptyTensor()
        df = _FakeDataFrame(shape=(100, 3), columns=["id", "title", "score"])
        vec = [i * 0.5 for i in range(1536)]
        vec_tuple = tuple(range(40))
        bool_list = [True, False] * 20
        big_str = "x" * (262_144 + 50)
        long_list = [f"item-{i}" for i in range(60)]

        ldbg.log(
            "Auth Bearer secret-jwt-xyz and sk-proj-abcdef12345678",
            tensor=tensor,
            list_tensor=list_tensor,
            broken_tensor=broken_tensor,
            empty_tensor=empty_tensor,
            df=df,
            vec=vec,
            vec_tuple=vec_tuple,
            bools=bool_list,
            circ=circ,
            deep=deep,
            nan=float("nan"),
            inf=float("inf"),
            ninf=float("-inf"),
            raw_bytes=b"hello",
            raw_bytearray=bytearray(b"world!"),
            custom=_CustomObj(),
            big_str=big_str,
            long_list=long_list,
            **{
                "authorization": "Bearer secret",
                "cookie": "sid=abc",
                "set-cookie": "sid=def",
                "api_key": "my-secret-key",
                "apikey": "another-key",
                "secret": "s3cr3t",
                "token": "raw-tok",
                "tokens": "raw-toks",
                "auth_token": "secret-auth",
                "accessToken": "secret-access",
                "api_token": "secret-api",
                "access_token": "tok-123",
                "password": "pw",
                "credential": "cred",
                "prompt_tokens": 42,
                "completion_tokens": 17,
                "max_tokens": 1024,
                "tokenCount": 59,
                "input_tokens": 40,
                "output_tokens": 17,
                "total_tokens": 59,
                "cached_tokens": 8,
            },
        )
        ldbg.flush(1.0)

        events = self.collector.all_events()
        self.assertEqual(len(events), 1)
        ev = events[0]
        self.assertNotIn("secret-jwt-xyz", ev["message"])
        self.assertNotIn("sk-proj-abcdef12345678", ev["message"])
        self.assertIn("Bearer [REDACTED]", ev["message"])

        data = ev["data"]
        self.assertEqual(
            data["tensor"],
            {
                "__ldbg": "tensor",
                "shape": [2, 5],
                "dtype": "float32",
                "min": 0.0,
                "max": 9.0,
                "sample": [0.0, 1.0, 2.0, 3.0, 4.0, 5.0],
            },
        )
        self.assertEqual(
            data["list_tensor"],
            {
                "__ldbg": "tensor",
                "shape": [2, 2],
                "dtype": "int64",
                "min": 1,
                "max": 4,
                "sample": [1, 2, 3, 4],
            },
        )
        self.assertEqual(data["broken_tensor"]["__ldbg"], "tensor")
        self.assertEqual(data["broken_tensor"]["shape"], [2, 2])
        self.assertEqual(data["broken_tensor"]["dtype"], "float16")
        self.assertIsNone(data["broken_tensor"]["min"])

        self.assertEqual(data["empty_tensor"]["__ldbg"], "tensor")
        self.assertEqual(data["empty_tensor"]["shape"], [0])
        self.assertEqual(data["empty_tensor"]["sample"], [])

        self.assertEqual(
            data["df"],
            {
                "__ldbg": "dataframe",
                "shape": [100, 3],
                "columns": ["id", "title", "score"],
            },
        )
        self.assertEqual(
            data["vec"],
            {
                "__ldbg": "vector",
                "len": 1536,
                "min": 0.0,
                "max": 1535 * 0.5,
                "sample": [0.0, 0.5, 1.0, 1.5, 2.0, 2.5],
            },
        )
        self.assertEqual(data["vec_tuple"]["__ldbg"], "vector")
        self.assertEqual(data["vec_tuple"]["len"], 40)
        self.assertIsInstance(data["bools"], list)
        self.assertEqual(len(data["bools"]), 40)

        self.assertEqual(data["circ"]["self"], "[Circular]")
        self.assertIn("[MaxDepth]", json.dumps(data["deep"]))
        self.assertEqual(data["nan"], "NaN")
        self.assertEqual(data["inf"], "Infinity")
        self.assertEqual(data["ninf"], "-Infinity")
        self.assertEqual(data["raw_bytes"], "<bytes len=5>")
        self.assertEqual(data["raw_bytearray"], "<bytes len=6>")
        self.assertEqual(data["custom"], "<CustomObj value=42>")
        self.assertRegex(data["big_str"], r"\[truncated 50 chars\]$")
        self.assertEqual(len(data["long_list"]), 51)
        self.assertEqual(data["long_list"][-1], "... (+10 more)")

        for key in (
            "authorization",
            "cookie",
            "set-cookie",
            "api_key",
            "apikey",
            "secret",
            "token",
            "tokens",
            "auth_token",
            "accessToken",
            "api_token",
            "access_token",
            "password",
            "credential",
        ):
            self.assertEqual(data[key], "[REDACTED]", f"{key} should be redacted")

        self.assertEqual(data["prompt_tokens"], 42)
        self.assertEqual(data["completion_tokens"], 17)
        self.assertEqual(data["max_tokens"], 1024)
        self.assertEqual(data["tokenCount"], 59)
        self.assertEqual(data["input_tokens"], 40)
        self.assertEqual(data["output_tokens"], 17)
        self.assertEqual(data["total_tokens"], 59)
        self.assertEqual(data["cached_tokens"], 8)

    def test_offline_collector_never_raises_or_blocks(self) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", 0))
        closed_port = sock.getsockname()[1]
        sock.close()

        t0 = time.monotonic()
        ldbg.init(project="offline", url=f"http://127.0.0.1:{closed_port}")
        with ldbg.step("offline_step") as s:
            s.set_output({"x": 1})
            ldbg.log("still running")
            ldbg.error(RuntimeError("nonfatal"))
        ldbg.flush(0.2)
        elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 0.5)

    def test_asgi_middleware_traceparent_x_header_and_fallback(self) -> None:
        ldbg.init(project="py-asgi", url=self.collector.url)

        async def app(scope: dict, receive: object, send: object) -> None:
            with ldbg.step("db_query", kind="fn") as s:
                s.set_output({"rows": 3})
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"ok"})

        wrapped = ldbg.asgi_middleware(app)

        async def noop_receive() -> dict:
            return {"type": "http.request", "body": b""}

        async def noop_send(msg: dict) -> None:
            return None

        # 1. Valid W3C traceparent
        scope_valid = {
            "type": "http",
            "method": "POST",
            "path": "/chat",
            "headers": [
                (
                    b"traceparent",
                    b"00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
                )
            ],
        }
        asyncio.run(wrapped(scope_valid, noop_receive, noop_send))

        # 2. x-ldbg-trace-id header
        scope_x = {
            "type": "http",
            "method": "GET",
            "path": "/health",
            "headers": [(b"x-ldbg-trace-id", b"aabbccdd11223344aabbccdd11223344")],
        }
        asyncio.run(wrapped(scope_x, noop_receive, noop_send))

        # 3. Malformed traceparent -> silent fallback to fresh trace_id
        scope_bad = {
            "type": "http",
            "method": "GET",
            "path": "/bad",
            "headers": [(b"traceparent", b"garbage")],
        }
        asyncio.run(wrapped(scope_bad, noop_receive, noop_send))
        ldbg.flush(1.0)

        spans = self.collector.all_spans()
        http_spans = [s for s in spans if s["kind"] == "http"]
        self.assertEqual(len(http_spans), 3)

        by_name = {s["name"]: s for s in http_spans}
        s_valid = by_name["POST /chat"]
        self.assertEqual(s_valid["traceId"], "4bf92f3577b34da6a3ce929d0e0e4736")
        self.assertEqual(s_valid["parentSpanId"], "00f067aa0ba902b7")
        child_valid = [
            s
            for s in spans
            if s["name"] == "db_query" and s["traceId"] == "4bf92f3577b34da6a3ce929d0e0e4736"
        ][0]
        self.assertEqual(child_valid["parentSpanId"], s_valid["spanId"])

        s_x = by_name["GET /health"]
        self.assertEqual(s_x["traceId"], "aabbccdd11223344aabbccdd11223344")
        self.assertIsNone(s_x.get("parentSpanId"))

        s_bad = by_name["GET /bad"]
        self.assertRegex(s_bad["traceId"], r"^[0-9a-f]{32}$")
        self.assertNotEqual(s_bad["traceId"], "0" * 32)
        self.assertIsNone(s_bad.get("parentSpanId"))

    def test_capture_logging_forwards_records_attached_to_active_step(self) -> None:
        ldbg.init(project="py-logging", url=self.collector.url, capture_logging=True)
        logger = logging.getLogger("test_ldbg_capture")

        with ldbg.step("logged_step") as s:
            logger.warning("cache %s", "miss")
            logger.error("upstream timeout")
            active_trace = s.trace_id
            active_span = s.span_id

        # Disable logging capture so later tests aren't affected
        ldbg.init(project="py-logging-off", url=self.collector.url, capture_logging=False)
        ldbg.flush(1.0)

        events = self.collector.all_events()
        msgs = {e["message"]: e for e in events}
        self.assertIn("cache miss", msgs)
        self.assertIn("upstream timeout", msgs)
        self.assertEqual(msgs["cache miss"]["level"], "warn")
        self.assertEqual(msgs["cache miss"]["traceId"], active_trace)
        self.assertEqual(msgs["cache miss"]["spanId"], active_span)
        self.assertEqual(msgs["upstream timeout"]["level"], "error")
        self.assertEqual(msgs["upstream timeout"]["traceId"], active_trace)
        self.assertEqual(msgs["upstream timeout"]["spanId"], active_span)

    def test_env_vars_used_for_url_project_and_run_id(self) -> None:
        env = {
            "LDBG_URL": self.collector.url,
            "LDBG_PROJECT": "env-proj",
            "LDBG_RUN_ID": "env-run-123",
        }
        with mock.patch.dict(os.environ, env, clear=False):
            ldbg.init()
            ldbg.log("hello from env")
            ldbg.flush(1.0)

        runs = self.collector.all_runs()
        self.assertTrue(any(r["id"] == "env-run-123" and r["project"] == "env-proj" for r in runs))
        events = self.collector.all_events()
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["runId"], "env-run-123")
        self.assertEqual(events[0]["project"], "env-proj")

    def test_ldbg_port_fallback_and_excepthook(self) -> None:
        port = self.collector.url.rsplit(":", 1)[1]
        clean_env = dict(os.environ)
        clean_env.pop("LDBG_URL", None)
        clean_env["LDBG_PORT"] = port

        with mock.patch.dict(os.environ, clean_env, clear=True):
            ldbg.init(project="port-proj", capture_exceptions=True)
            try:
                raise RuntimeError("uncaught crash")
            except RuntimeError as exc:
                # Invoke the installed excepthook directly without crashing unittest
                orig = ldbg._client._orig_excepthook
                with mock.patch.object(ldbg._client, "_orig_excepthook", None):
                    sys.excepthook(type(exc), exc, exc.__traceback__)
                ldbg._client._orig_excepthook = orig
            ldbg.flush(1.0)

        events = self.collector.all_events()
        self.assertTrue(
            any(
                e["source"] == "unhandled_error"
                and e["level"] == "error"
                and "uncaught crash" in e["message"]
                for e in events
            )
        )

    def test_step_safety_with_failing_mapping_bad_exc_str_and_context_reset(self) -> None:
        from collections.abc import Mapping

        class BrokenMapping(Mapping):
            def __getitem__(self, key: object) -> object:
                raise RuntimeError("mapping getitem failed")

            def __iter__(self):
                raise RuntimeError("mapping iter failed")

            def __len__(self) -> int:
                return 1

        class BadStrError(Exception):
            def __str__(self) -> str:
                raise RuntimeError("broken __str__")

        ldbg.init(project="py-safety", url=self.collector.url)

        broken = BrokenMapping()

        @ldbg.step("sync_broken_map")
        def sync_fn() -> BrokenMapping:
            return broken

        @ldbg.step("async_broken_map")
        async def async_fn() -> BrokenMapping:
            return broken

        self.assertIs(sync_fn(), broken)
        self.assertIs(asyncio.run(async_fn()), broken)

        # Bad __str__ on exception still records error span without crashing sanitizer
        sanitized_exc = ldbg.sanitize_value(BadStrError())
        self.assertEqual(sanitized_exc["name"], "BadStrError")
        self.assertEqual(sanitized_exc["message"], "<BadStrError>")

        # _StepContext.__exit__ resets stack ContextVar even if handle.finish raises
        ctx = ldbg.step("ctx_reset_check")
        with mock.patch.object(ldbg.StepHandle, "finish", side_effect=RuntimeError("finish failed")):
            with ctx:
                self.assertEqual(len(ctx._active_stack.get()), 1)
        self.assertEqual(ctx._active_stack.get(), ())

        ldbg.flush(1.0)
        spans = {s["name"]: s for s in self.collector.all_spans()}
        self.assertEqual(spans["sync_broken_map"]["status"], "ok")
        self.assertEqual(spans["sync_broken_map"]["output"], "[Unserializable]")
        self.assertEqual(spans["async_broken_map"]["status"], "ok")
        self.assertEqual(spans["async_broken_map"]["output"], "[Unserializable]")

    def test_concurrent_lazy_init_initializes_once(self) -> None:
        fresh_client = ldbg._LdbgClient()
        orig_excepthook = sys.excepthook
        configure_calls = 0
        orig_configure_locked = fresh_client._configure_locked

        def counted_configure_locked(*args: object, **kwargs: object) -> None:
            nonlocal configure_calls
            configure_calls += 1
            time.sleep(0.02)
            orig_configure_locked(*args, **kwargs)

        try:
            with (
                mock.patch.dict(
                    os.environ,
                    {"LDBG_URL": self.collector.url, "LDBG_PROJECT": "py-lazy-threads"},
                    clear=False,
                ),
                mock.patch.object(ldbg, "_client", fresh_client),
                mock.patch.object(
                    fresh_client, "_configure_locked", side_effect=counted_configure_locked
                ),
            ):
                barrier = threading.Barrier(8)
                errors: list[BaseException] = []

                def worker(idx: int) -> None:
                    try:
                        barrier.wait(timeout=2.0)
                        with ldbg.step(f"thread_step_{idx}"):
                            ldbg.log(f"thread_log_{idx}")
                    except BaseException as exc:  # pragma: no cover
                        errors.append(exc)

                threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=5.0)

                fresh_client.flush(1.0)
                self.assertEqual(errors, [])
                self.assertEqual(configure_calls, 1)
                self.assertEqual(len(self.collector.all_runs()), 1)
                self.assertEqual(len(self.collector.all_spans()), 8)
                self.assertEqual(len(self.collector.all_events()), 8)
        finally:
            sys.excepthook = orig_excepthook
            if fresh_client._worker is not None:
                fresh_client._worker.close(timeout=0.5)


if __name__ == "__main__":
    unittest.main()
