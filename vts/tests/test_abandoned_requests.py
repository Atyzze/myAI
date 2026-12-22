"""A request whose client has gone away must not keep the model from the ones that wait."""

import ast
import http.client
import importlib.util
import io
import os
import socket
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import types
import unittest
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SERVER = ROOT / "server.py"


def load(names, namespace):
    """Top-level definitions of server.py, without importing it (which loads the models)."""
    source = SERVER.read_text(encoding="utf-8")
    for node in ast.parse(source).body:
        if isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name in names:
            exec(ast.get_source_segment(source, node), namespace)
    return [namespace[name] for name in names]


class Audio(list):
    wiped = False

    def fill(self, value):
        self.wiped = True


class StopWorkingTests(unittest.TestCase):
    def setUp(self):
        self.gone = threading.Event()
        self.worked = []
        self.embedded = []
        self.audio = Audio([0.0] * 16000)

    def server(self, leave_after=None):
        def segments():
            for i in range(10):
                self.worked.append(i)
                if leave_after is not None and i == leave_after:
                    self.gone.set()
                yield types.SimpleNamespace(start=i, end=i + 1, text=f" word {i}")

        def transcribe(audio, **options):
            return segments(), types.SimpleNamespace(language="en", duration=10.0)

        namespace = {
            "threading": threading, "SAMPLE_RATE": 16000, "embedder": None,
            "model": types.SimpleNamespace(transcribe=transcribe),
            "_parse_pcm_wav": lambda payload: self.audio, "_wipe_bytearray": lambda payload: None,
            "embed_segments": lambda audio, rows: self.embedded.append(len(rows)),
        }
        return load(["Abandoned", "transcribe_in_memory"], namespace)

    def test_a_client_that_waits_gets_everything(self):
        _, transcribe = self.server()
        body, seconds = transcribe(bytearray(b"x"), None, self.gone)
        self.assertEqual((len(body["segments"]), body["text"][:13], seconds), (10, "word 0 word 1", 1.0))
        self.assertEqual(self.embedded, [10])

    def test_the_model_stops_soon_after_the_client_has_gone(self):
        abandoned, transcribe = self.server(leave_after=2)
        with self.assertRaises(abandoned):
            transcribe(bytearray(b"x"), None, self.gone)
        self.assertEqual(self.worked, [0, 1, 2])
        self.assertEqual(self.embedded, [], "nor are its voices worked out")
        self.assertTrue(self.audio.wiped, "its audio is wiped like any other")

    def test_a_request_abandoned_while_it_waited_is_not_begun(self):
        abandoned, transcribe = self.server()
        self.gone.set()
        with self.assertRaises(abandoned):
            transcribe(bytearray(b"x"), None, self.gone)
        self.assertEqual(self.worked, [])


FAKE_MODEL = '''
import sys, time, types
class WhisperModel:
    def __init__(self, *args, **kwargs):
        pass
    def transcribe(self, audio, language=None, **options):
        def segments():
            for i in range(40):
                time.sleep(0.05)
                print("WORKED", file=sys.stderr, flush=True)
                yield types.SimpleNamespace(start=i, end=i + 1, text="x")
        return segments(), types.SimpleNamespace(language="en", duration=1.0)
'''


def wav(seconds=1):
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(b"\0\0" * 16000 * seconds)
    return out.getvalue()


@unittest.skipUnless(all(importlib.util.find_spec(m) for m in ("fastapi", "uvicorn", "numpy")), "the server's own packages are not installed")
class RunningServerTests(unittest.TestCase):
    """The real server over a real connection, with only the model stood in for."""

    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        root = Path(self.td.name)
        (root / "lib").mkdir()
        (root / "lib/faster_whisper.py").write_text(textwrap.dedent(FAKE_MODEL))
        (root / "model").mkdir()
        for name in ("config.json", "model.bin", "tokenizer.json"):
            (root / "model" / name).write_text("{}")
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        self.log = open(root / "log", "w+")
        env = {**os.environ, "PYTHONPATH": str(root / "lib"), "VTS_SYSTEM_PYTHON": "1", "VTS_BIND_HOST": "127.0.0.1", "VTS_BIND_PORT": str(self.port),
               "VTS_TLS_ENABLED": "0", "TLS_ENABLED": "0", "DEVICE": "cpu", "COMPUTE_TYPE": "int8", "DIARIZE": "0", "MODEL_DIR": str(root / "model"),
               "MAX_REQUESTS": "3"}
        env.pop("RAM_TMP_DIR", None)
        self.server = subprocess.Popen([sys.executable, str(SERVER)], env=env, stderr=self.log, stdout=self.log)
        for _ in range(200):
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=1).close()
                break
            except OSError:
                if self.server.poll() is not None:
                    self.fail(self.said())
                time.sleep(0.05)

    def tearDown(self):
        self.server.kill()
        self.server.wait()
        self.log.close()
        self.td.cleanup()

    def said(self):
        return Path(self.log.name).read_text()

    def post(self, timeout=30):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            connection.request("POST", "/transcribe", wav(), {"Content-Type": "audio/wav"})
            response = connection.getresponse()
            return response.status, response.read(), response.headers
        except TimeoutError:
            return None, b"", {}
        finally:
            connection.close()

    def test_the_server_notices_a_client_that_leaves(self):
        self.assertIsNone(self.post(timeout=0.3)[0])
        for _ in range(60):
            if "event=transcribe_abandoned" in self.said():
                break
            time.sleep(0.05)
        self.assertIn("status=499", self.said())
        worked = self.said().count("WORKED")
        self.assertLess(worked, 20, "of the 40 pieces its audio had")
        time.sleep(0.3)
        self.assertEqual(self.said().count("WORKED"), worked, "and the model is free")
        self.assertEqual(self.post()[0], 200)

    def test_more_than_it_takes_at_once_are_told_to_come_back(self):
        with ThreadPoolExecutor(6) as pool:
            answers = list(pool.map(lambda _: self.post(), range(6)))
        self.assertEqual(sorted(a[0] for a in answers), [200, 200, 200, 503, 503, 503])
        refused = next(a for a in answers if a[0] == 503)
        self.assertEqual(refused[2]["Retry-After"], "2")
        self.assertIn("no-store", refused[2]["Cache-Control"])
        self.assertEqual(self.post()[0], 200, "and it takes new ones again after")


if __name__ == "__main__":
    unittest.main()
