"""Build a reproducible, source-only Codex skill. No checkout or Git export."""

import hashlib
import json
import re
from pathlib import Path
from zipfile import ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
NAME = "kcls-private-setup"
SKILL = ROOT / "installer" / NAME
SITE = "assets/site/"
FILES = {
    "SKILL.md": SKILL / "SKILL.md",
    "references/setup.md": ROOT / "README.md",
    "scripts/prepare.mjs": SKILL / "scripts/prepare.mjs",
    "scripts/provision.js": SKILL / "scripts/provision.js",
    "LICENSE": ROOT.parent.parent / "LICENSE",
    SITE + ".gitignore": SKILL / "site.gitignore",
    SITE + ".openai/hosting.json": ROOT / "hosting.template.json",
    **{
        SITE + name: ROOT / name
        for name in (
            "drizzle/0000_sessions.sql",
            "drizzle/0001_pending.sql",
            "worker/index.js",
            "scripts/build.sh",
            "scripts/validate-artifact.mjs",
            "package.json",
            "test.mjs",
        )
    },
}


def contents():
    data = {}
    for name, path in FILES.items():
        if not path.is_file() or path.resolve() != path or path.stat().st_nlink != 1:
            raise ValueError(f"Expected a regular file for {name}")
        data[name] = path.read_bytes()
    return data


def hashes(data):
    return {name: hashlib.sha256(body).hexdigest() for name, body in data.items()}


def verify(data):
    if data.keys() != FILES.keys():
        raise ValueError("Unexpected source inventory")
    for name, body in data.items():
        source = body.decode()
        # Only fictional test hosts and the KCLS catalog are portable.
        hosts = re.findall(r"https?://([\w.:-]+)", source)
        if any(
            host != "kcls.bibliocommons.com" and not host.endswith(".invalid")
            for host in hosts
        ) or re.search(
            r"(?i)(?:/Users/|/home/|[\w.+-]+@[\w.-]+\.[a-z]+|"
            r"""["']?(?:project_id|plugin_id|SITE_ORIGIN|SESSION_KEY)["']?"""
            r"""\s*[:=]\s*["'][^"']+["']|"""
            r"\b(?:proj|site|plugin|user)[_-][a-z0-9-]{12,}\b|"
            r"\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|"
            r"[A-Za-z0-9+/]{43}=|\b\d{13,}\b)",
            source,
        ):
            raise ValueError(f"Non-portable value in {name}")
    pins = (SKILL / "pins.json").read_bytes()
    if hashes(data) != json.loads(pins):
        raise ValueError("Review changed files and update pins.json")
    return (json.dumps(hashes(data), indent=2) + "\n").encode()


def build():
    data = contents()
    data["pins.json"] = verify(data)
    output = ROOT / "build" / (NAME + ".zip")
    output.parent.mkdir(exist_ok=True)
    with ZipFile(output, "w") as archive:
        for name, body in sorted(data.items()):
            archive.writestr(ZipInfo(NAME + "/" + name), body)
    return output


if __name__ == "__main__":
    result = build()
    print(result.name, hashlib.sha256(result.read_bytes()).hexdigest())
