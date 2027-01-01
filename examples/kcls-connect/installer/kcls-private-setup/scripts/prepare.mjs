import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = join(root, "assets/site");
const pins = JSON.parse(readFileSync(join(root, "pins.json"), "utf8"));

function checkTree(dir, prefix = "", project) {
  const files = [];
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    const key = prefix + name;
    const entry = lstatSync(file);
    if (entry.isDirectory()) {
      files.push(...checkTree(file, key + "/", project));
    } else {
      assert(entry.isFile() && entry.nlink === 1, "Expected regular files");
      if (project && key === "assets/site/.openai/hosting.json") {
        const expected = JSON.parse(readFileSync(join(root, key)));
        assert.deepEqual(JSON.parse(readFileSync(file)), { ...expected, project_id: project });
      } else if (key !== "pins.json") {
        const actual = createHash("sha256").update(readFileSync(file)).digest("hex");
        assert(actual === pins[key], "Unexpected or modified installer file");
      }
      files.push(key);
    }
  }
  return files;
}

assert.deepEqual(checkTree(root).sort(), [...Object.keys(pins), "pins.json"].sort());
const [helpers, checkout] = process.argv.slice(2);
if (helpers === "--check-source") {
  assert(checkout);
  const keys = Object.keys(pins).filter(name => name.startsWith("assets/site/"));
  assert.deepEqual(checkTree(process.cwd(), "assets/site/", checkout).sort(), keys.sort());
} else if (helpers || checkout) {
  assert(Number(process.versions.node.split(".")[0]) >= 24, "Use Node 24+");
  assert(isAbsolute(helpers) && isAbsolute(checkout), "Use absolute paths");
  const run = (file, args) => execFileSync(file, args, { cwd: checkout, stdio: "pipe" });
  assert(!lstatSync(checkout + ".tar.gz", {throwIfNoEntry:false}), "Archive exists");
  mkdirSync(checkout, { mode: 0o700 }); // Exclusive. Never reuse a prior Site or repo.
  for (const file of ["project-setup", "set-project-id", "site-workflow"]) {
    assert(lstatSync(join(helpers, file + ".mjs")).isFile());
  }
  for (const file of ["git", "bash", "tar"]) run(file, ["--version"]);
  run(process.execPath, [join(helpers, "project-setup.mjs"), "--template-source", source]);
  run(process.execPath, ["--test", "test.mjs"]);
  console.log("kcls-" + randomBytes(12).toString("hex"));
}
