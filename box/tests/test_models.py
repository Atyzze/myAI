import json
import os
import stat
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import myai_models as models  # noqa: E402

FAKE_OLLAMA = """#!/bin/sh
state="$(dirname "$0")/pulled"
case "$1" in
  list) echo "NAME ID SIZE MODIFIED"; [ -f "$state" ] && echo "$(cat "$state") abc 1GB now"; exit 0;;
  pull) echo "$2" > "$state"; exit 0;;
esac
exit 2
"""


PIN = "0123456789abcdef0123456789abcdef01234567"
OTHER_PIN = "89abcdef0123456789abcdef0123456789abcdef"


def fake_snapshot(repo_id, revision, local_dir, allow_patterns):
    folder = Path(local_dir)
    names = ("hyperparams.yaml", "embedding_model.ckpt") if "spkrec" in repo_id else ("config.json", "model.bin", "tokenizer.json")
    for name in names:
        (folder / name).write_text("x")
    (folder / ".cache").mkdir()


class ModelFetchTests(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.TemporaryDirectory()
        self.root = Path(self.td.name)
        self.ollama = self.root / "ollama"
        self.ollama.write_text(FAKE_OLLAMA)
        self.ollama.chmod(self.ollama.stat().st_mode | stat.S_IEXEC)
        self.hub = types.SimpleNamespace(snapshot_download=mock.Mock(side_effect=fake_snapshot))
        self.patch = mock.patch.dict(sys.modules, {"huggingface_hub": self.hub})
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        self.td.cleanup()

    def run_plan(self, **plan):
        env = self.root / "models.env"
        env.write_text("".join(f"{k}={v}\n" for k, v in plan.items()))
        rc = models.main(["--plan", str(env), "--model-root", str(self.root / "models"),
                          "--state", str(self.root / "state.json"), "--ollama", str(self.ollama)])
        return rc, json.loads((self.root / "state.json").read_text())

    def test_first_boot_fetches_everything_and_second_boot_nothing(self):
        plan = dict(WHISPER_NAME="small", WHISPER_REPO="Systran/faster-whisper-small", WHISPER_REVISION=PIN,
                    EMBED_REPO="speechbrain/spkrec-ecapa-voxceleb", EMBED_REVISION=PIN, LLM_MODEL="qwen3:4b")
        rc, state = self.run_plan(**plan)
        self.assertEqual(rc, 0)
        self.assertEqual(set(state.values()), {"downloaded"})
        whisper = self.root / "models/whisper/small"
        self.assertTrue((whisper / "model.bin").is_file())
        self.assertFalse((whisper / ".cache").exists())
        self.assertFalse((self.root / "models/whisper/small.partial").exists())

        rc, state = self.run_plan(**plan)
        self.assertEqual(rc, 0)
        self.assertEqual(set(state.values()), {"present"})
        self.assertEqual(self.hub.snapshot_download.call_count, 2)

    def test_only_the_planned_version_is_fetched(self):
        plan = dict(WHISPER_NAME="tiny", WHISPER_REPO="Systran/faster-whisper-tiny", WHISPER_REVISION=PIN,
                    EMBED_REPO="speechbrain/spkrec-ecapa-voxceleb", EMBED_REVISION=OTHER_PIN, LLM_MODEL="")
        rc, _ = self.run_plan(**plan)
        self.assertEqual(rc, 0)
        asked = {c.kwargs["repo_id"]: c.kwargs["revision"] for c in self.hub.snapshot_download.call_args_list}
        self.assertEqual(asked, {plan["WHISPER_REPO"]: PIN, plan["EMBED_REPO"]: OTHER_PIN})
        self.assertEqual(json.loads((self.root / "models/embed/SOURCE.json").read_text())["revision"], OTHER_PIN)

        # A plan without a version does not fall back to whatever is newest.
        self.hub.snapshot_download.reset_mock()
        rc, state = self.run_plan(**{**plan, "WHISPER_NAME": "base", "WHISPER_REVISION": "main", "EMBED_REVISION": ""})
        self.assertEqual(rc, 1)
        self.assertIn("no version", state["whisper"])
        self.hub.snapshot_download.assert_not_called()

    def test_a_speaker_model_of_another_version_is_replaced_a_whisper_model_kept(self):
        plan = dict(WHISPER_NAME="tiny", WHISPER_REPO="Systran/faster-whisper-tiny", WHISPER_REVISION=PIN,
                    EMBED_REPO="speechbrain/spkrec-ecapa-voxceleb", EMBED_REVISION=PIN, LLM_MODEL="")
        self.run_plan(**plan)
        # As a box has them that fetched before versions were noted.
        for folder, repo in (("whisper/tiny", plan["WHISPER_REPO"]), ("embed", plan["EMBED_REPO"])):
            (self.root / "models" / folder / "SOURCE.json").write_text(json.dumps({"repo": repo, "fetched": 1}))
        self.hub.snapshot_download.side_effect = OSError("no network")
        rc, _ = self.run_plan(**plan)
        self.assertEqual(rc, 1)
        self.assertTrue((self.root / "models/embed/embedding_model.ckpt").is_file(), "what is there stays until the new one is")
        self.hub.snapshot_download.side_effect = fake_snapshot
        rc, state = self.run_plan(**plan)
        self.assertEqual((rc, state), (0, {"whisper": "present", "speaker embeddings": "downloaded"}))
        self.assertEqual(self.run_plan(**plan)[1]["speaker embeddings"], "present")

    def test_no_llm_planned_means_no_pull(self):
        rc, state = self.run_plan(WHISPER_NAME="tiny", WHISPER_REPO="Systran/faster-whisper-tiny", WHISPER_REVISION=PIN,
                                  EMBED_REPO="", LLM_MODEL="")
        self.assertEqual(rc, 0)
        self.assertEqual(list(state), ["whisper"])

    def test_a_failed_download_is_reported_and_retried_later(self):
        self.hub.snapshot_download.side_effect = OSError("no network")
        rc, state = self.run_plan(WHISPER_NAME="tiny", WHISPER_REPO="Systran/faster-whisper-tiny", WHISPER_REVISION=PIN,
                                  EMBED_REPO="", LLM_MODEL="qwen3:0.6b")
        self.assertEqual(rc, 1)
        self.assertTrue(state["whisper"].startswith("failed: OSError"))
        self.assertEqual(state["AI model qwen3:0.6b"], "downloaded")


if __name__ == "__main__":
    unittest.main()
