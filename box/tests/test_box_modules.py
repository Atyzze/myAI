"""The box's own configuration (nix/*.nix), held against the programs it serves. Nix is not needed:
these read the modules as text, and where nginx is installed run it with the rules they give it."""

import http.server
import json
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
NIX = REPO / "nix"
CLIENT = REPO / "client" / "src" / "js"
sys.path.insert(0, str(REPO / "box"))
import myai_probe as probe  # noqa: E402

MODULE = (NIX / "module.nix").read_text(encoding="utf-8")
FOLDERS = (NIX / "folders.nix").read_text(encoding="utf-8")
CALENDAR = (NIX / "calendar.nix").read_text(encoding="utf-8")


def locations() -> dict[str, str]:
    """The app's nginx locations: address -> what is configured for it."""
    block = MODULE[MODULE.index("appLocations = {"):]
    found = {}
    for match in re.finditer(r'^    "([^"\n]+)"(?:\.extraConfig = \'\'\n(.*?)\n    \'\';| = \{)', block, re.S | re.M):
        found[match.group(1)] = match.group(2) or ""
    return found


def ai_location() -> tuple[str, str]:
    [(address, rules)] = [(a, r) for a, r in locations().items() if "11434" in r]
    return address, rules


def ai_routes_of_the_app() -> set[str]:
    source = (CLIENT / "ai-server.js").read_text(encoding="utf-8")
    routes = set(re.findall(r"url\('(/[^']+)'\)", source)) | set(re.findall(r"\$\{base\}(/[A-Za-z0-9/]+)`", source))
    return routes


class AddressTests(unittest.TestCase):
    def served(self, path: str) -> bool:
        for address in locations():
            if address.startswith("= ") and path == address[2:]:
                return True
            if address.startswith("~ ") and re.search(address[2:], path):
                return True
        return False

    def test_the_apps_default_addresses_are_served(self):
        config = (CLIENT / "config.js").read_text(encoding="utf-8")
        ai = re.search(r"AI_URL:\s*'([^']+)'", config).group(1)
        default = re.search(r"'set-ai-url':\s*'([^']+)'", config).group(1)
        self.assertEqual(ai, default)
        routes = ai_routes_of_the_app()
        self.assertLessEqual({"/api/version", "/api/generate", "/v1/models"}, routes, "the app's own list was read")
        for route in sorted(routes):
            self.assertTrue(self.served(ai + route), f"{ai}{route}, which a fresh app asks, reaches the AI server")
            self.assertTrue(self.served("/ollama" + route), f"/ollama{route}, for pages of older builds")
        self.assertTrue(self.served("/transcribe"))
        self.assertTrue(self.served("/capabilities"))

    def test_what_the_app_does_not_use_is_not_served(self):
        for route in ("/api/pull", "/api/push", "/api/create", "/api/copy", "/api/delete", "/api/embed", "/api/blobs/sha256:0",
                      "/api/tags/../pull", "/api/generatex", "/v1/embeddings", "/", ""):
            for base in ("/ai", "/ollama"):
                self.assertFalse(self.served(base + route), f"{base}{route}")


NGINX = shutil.which("nginx")


class Upstream(http.server.BaseHTTPRequestHandler):
    seen: list[tuple[str, str, str | None, str | None]] = []

    def answer(self):
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.seen.append((self.command, self.path, self.headers.get("Host"), self.headers.get("Origin")))
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"{}")

    do_GET = do_POST = do_DELETE = answer

    def log_message(self, *_):
        pass


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@unittest.skipUnless(NGINX, "nginx not installed")
class NginxTests(unittest.TestCase):
    """nginx itself, with the module's rules for the AI server, in front of a stand-in for Ollama."""

    @classmethod
    def setUpClass(cls):
        cls.td = tempfile.TemporaryDirectory()
        root = Path(cls.td.name)
        (root / "www").mkdir()
        (root / "www/index.html").write_text("the app")
        cls.upstream = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        threading.Thread(target=cls.upstream.serve_forever, daemon=True).start()
        cls.port = free_port()
        address, rules = ai_location()
        rules = rules.replace("127.0.0.1:11434", f"127.0.0.1:{cls.upstream.server_port}")
        temp = "\n".join(f"{kind}_temp_path {root}/{kind};" for kind in ("client_body", "proxy", "fastcgi", "uwsgi", "scgi"))
        (root / "nginx.conf").write_text(
            f"daemon off;\nmaster_process off;\npid {root}/pid;\nerror_log {root}/error.log;\nevents {{}}\nhttp {{\n"
            f"access_log off;\n{temp}\nserver {{\nlisten 127.0.0.1:{cls.port};\n"
            f"location / {{ root {root}/www; index index.html; }}\nlocation {address} {{\n{rules}\n}}\n}}\n}}\n")
        cls.nginx = subprocess.Popen([NGINX, "-p", str(root), "-e", f"{root}/error.log", "-c", str(root / "nginx.conf")],
                                     stderr=subprocess.PIPE)
        for _ in range(100):
            try:
                socket.create_connection(("127.0.0.1", cls.port), timeout=1).close()
                break
            except OSError:
                if cls.nginx.poll() is not None:
                    raise RuntimeError(cls.nginx.stderr.read().decode())
                time.sleep(0.05)

    @classmethod
    def tearDownClass(cls):
        cls.nginx.terminate()
        cls.nginx.wait()
        cls.nginx.stderr.close()
        cls.upstream.shutdown()
        cls.upstream.server_close()
        cls.td.cleanup()

    def setUp(self):
        Upstream.seen.clear()

    def ask(self, method, path, **headers):
        request = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", method=method,
                                         data=b'{"model":"x"}' if method == "POST" else None,
                                         headers={k.replace("_", "-"): v for k, v in headers.items()})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(request, timeout=10) as response:
                return response.status
        except urllib.error.HTTPError as exc:
            exc.close()
            return exc.code

    def test_the_app_gets_through_as_a_local_client(self):
        for route in sorted(ai_routes_of_the_app()):
            method = "GET" if route in ("/api/version", "/api/tags", "/api/ps", "/v1/models") else "POST"
            for base in ("/ai", "/ollama"):
                self.assertEqual(self.ask(method, base + route, Origin="https://192.168.1.20", Sec_Fetch_Site="same-origin"), 200)
                self.assertEqual(Upstream.seen.pop(), (method, route, "localhost:11434", None))

    def test_models_cannot_be_changed_from_the_network(self):
        for method, route in (("POST", "/api/pull"), ("POST", "/api/create"), ("POST", "/api/copy"), ("DELETE", "/api/delete"),
                              ("POST", "/api/../api/pull"), ("POST", "/api/tags/%2e%2e/pull")):
            for base in ("/ai", "/ollama"):
                self.assertGreaterEqual(self.ask(method, base + route), 400, f"{method} {base}{route}")
        self.assertEqual(Upstream.seen, [], "nothing of it reached the AI server")

    def test_another_website_cannot_use_the_model(self):
        for site in ("cross-site", "same-site"):
            self.assertEqual(self.ask("POST", "/ai/api/generate", Origin="https://example.com", Sec_Fetch_Site=site), 403)
        self.assertEqual(Upstream.seen, [])


class WhoMayReadTests(unittest.TestCase):
    def test_pipelines_cannot_read_the_calendars(self):
        [rule] = re.findall(r'^\s*"[aA]\+? \$\{storage\} (.*)"$', CALENDAR, re.M)
        granted = set(re.findall(r"group:([\w-]+):", rule))
        self.assertEqual(granted, {"myai-backup-reader"})
        users = FOLDERS[FOLDERS.index("users.users ="):FOLDERS.index("systemd.tmpfiles.rules")]
        pipelines, rest = users.split(") pipelines", 1)
        self.assertIn('extraGroups = [ "myai-reader" ];', pipelines, "a pipeline reads input/")
        self.assertNotIn("myai-backup-reader", pipelines)
        self.assertEqual(rest.count('"myai-backup-reader"'), 1)
        backup = rest[rest.index("myai-backup = {"):]
        self.assertIn('"myai-backup-reader"', backup[:backup.index("};")], "the backup reads the calendars")
        self.assertIn("myai-backup-reader = { };", FOLDERS, "the group exists with backups off too, for the rule that names it")

    def test_a_box_that_let_pipelines_in_before_is_put_right(self):
        [letter] = re.findall(r'^\s*"([aA]\+?) \$\{storage\} ', CALENDAR, re.M)
        self.assertEqual(letter, "A", "the rule goes over the files that are there, and replaces what they grant")


class TranscriptionServerTests(unittest.TestCase):
    def test_it_cannot_reach_the_network(self):
        unit = MODULE[MODULE.index("systemd.services.vts = {"):MODULE.index("# ---- Ollama")]
        self.assertRegex(unit, r'IPAddressDeny = "any";')
        self.assertRegex(unit, r'IPAddressAllow = "localhost";')


class ModelVersionTests(unittest.TestCase):
    def test_every_model_has_an_exact_version(self):
        repos = {repo for repo, *_ in probe.WHISPER_MODELS.values()} | {probe.EMBED_REPO}
        self.assertEqual(set(probe.MODEL_REVISIONS), repos)
        for repo, revision in probe.MODEL_REVISIONS.items():
            self.assertRegex(revision, r"^[0-9a-f]{40}$", repo)

    def test_the_plan_names_them(self):
        hardware = probe.Hardware(arch="x86_64", cpu_model="test", cores=8, ram_gib=16, gpus=[])
        env = probe.env_files(probe.plan(hardware), "/models")["models.env"]
        plan = dict(line.split("=", 1) for line in env.splitlines())
        self.assertEqual(plan["WHISPER_REVISION"], probe.MODEL_REVISIONS[plan["WHISPER_REPO"]])
        self.assertEqual(plan["EMBED_REVISION"], probe.MODEL_REVISIONS[probe.EMBED_REPO])

    def test_the_transcription_servers_own_installer_uses_the_same(self):
        source = (REPO / "vts" / "install.py").read_text(encoding="utf-8")
        block = re.search(r"PINNED_REVISIONS = (\{.*?\n\})", source, re.S).group(1)
        pinned = json.loads(re.sub(r",\s*\}", "}", block))
        self.assertEqual(pinned, {repo: probe.MODEL_REVISIONS[repo] for repo in pinned})


if __name__ == "__main__":
    unittest.main()
