"""Offline installer and distribution boundary tests."""

import json
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

from package import FILES, NAME, ROOT, SITE, build, contents, verify


class Distribution(unittest.TestCase):
    def test_archive(self):
        path = build()
        first = path.read_bytes()
        self.assertEqual(first, build().read_bytes())
        with tempfile.TemporaryDirectory(dir=path.parent) as sandbox:
            with ZipFile(path) as archive:
                self.assertCountEqual(
                    archive.namelist(),
                    [NAME + "/" + key for key in [*FILES, "pins.json"]],
                )
                archive.extractall(sandbox)
            skill = Path(sandbox).resolve() / NAME
            template = skill / SITE
            manifest = ".openai/hosting.json"
            expected = {"d1": "DB", "r2": None, "capabilities": ["mcp"]}
            self.assertEqual(json.loads((template / manifest).read_bytes()), expected)

            def check(directory, *args, good=True):
                result = subprocess.run(
                    ["node", skill / "scripts/prepare.mjs", *args],
                    cwd=directory,
                    capture_output=True,
                )
                self.assertEqual(result.returncode == 0, good)

            check(skill)
            for project in ["first", "second"]:
                dest = skill.parent / project
                shutil.copytree(template, dest)
                (dest / manifest).write_text(
                    json.dumps(dict(expected, project_id=project))
                )
                check(dest, "--check-source", project)
                check(dest, "--check-source", "other", good=False)
                (dest / ".env").write_text("unexpected")
                check(dest, "--check-source", project, good=False)
                (dest / ".env").unlink()
                for command in (
                    ["node", "--test", "test.mjs"],
                    ["bash", "scripts/build.sh"],
                    ["node", "scripts/validate-artifact.mjs", project],
                ):
                    subprocess.run(command, cwd=dest, check=True, capture_output=True)
                dist = dest / "dist"
                self.assertCountEqual(
                    [str(p.relative_to(dist)) for p in dist.rglob("*") if p.is_file()],
                    [manifest, "server/index.js"],
                )
            worker = template / "worker/index.js"
            worker.write_bytes(worker.read_bytes() + b"\n")
            check(skill, good=False)
            worker.unlink()
            worker.symlink_to(ROOT / "worker/index.js")
            check(skill, good=False)

    def test_reject_nonportable_or_unpinned_source(self):
        data = contents()
        for addition in [
            b'{"project_id":"example"}',
            b"https://wrong.example",
            b"SESSION_KEY=" + b"a" * 43 + b"=",
            b"/Users/example/",
            b"plugin_" + b"a" * 25,
        ]:
            with self.assertRaisesRegex(ValueError, "Non-portable"):
                verify({**data, "SKILL.md": data["SKILL.md"] + addition})
        with self.assertRaisesRegex(ValueError, "inventory"):
            verify({**data, ".env": b""})
        with self.assertRaisesRegex(ValueError, "pins"):
            verify({**data, "SKILL.md": b"changed"})

    def test_no_action_server_or_background_calls(self):
        source = (ROOT / "worker/index.js").read_text()
        self.assertNotRegex(
            source,
            r"\b(import|require|console|WebSocket|setInterval|scheduled|PUT|PATCH)\b"
            r"|place_hold|cancel_hold|borrow_digital|/gateway/|/api/",
        )
        self.assertEqual(re.findall(r"method:\s*['\"](\w+)", source), ["POST"])
        self.assertEqual(source.count("=> fetch("), 1)
        self.assertEqual(
            set(re.findall(r"https://[\w.-]+", source)),
            {"https://kcls.bibliocommons.com"},
        )
        self.assertFalse(any(name.endswith((".py", ".toml")) for name in FILES))


if __name__ == "__main__":
    unittest.main()
