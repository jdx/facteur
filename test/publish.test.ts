// Runs the steps of the publish job, as they are in release.yml, with a stand-in
// for `gh`. They get no credentials, and find no other program than `cat`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { parse } from "yaml";

const PLANNED = "a".repeat(40);
const OTHER = "b".repeat(40);
// The workflow runs on main, so this is never the commit to publish.
const WORKFLOW = "c".repeat(40);
const REPO = "octo/hello";
const BRANCH = "release/1.2.3";
const TAG = "v1.2.3";

const root = mkdtempSync(join(tmpdir(), "facteur-"));
after(() => rmSync(root, { recursive: true }));
const bin = join(root, "bin");
mkdirSync(bin);
symlinkSync("/bin/cat", join(bin, "cat"));
// Like the real one, it prints the answer of a failed request to stdout. A call
// that it doesn't know fails with status 99.
writeFileSync(
  join(bin, "gh"),
  `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { parseArgs } = require("node:util");
const { heads, tags, releases, broken } = JSON.parse(readFileSync("../world.json", "utf8"));
const string = { type: "string" };
const unknown = (why) => { console.error("unexpected gh call: " + why); process.exit(99); };
process.on("uncaughtException", (error) => unknown(error.message));
const [command, ...args] = process.argv.slice(2);

if (command === "api") {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { jq: string, paginate: { type: "boolean" } } });
  const [, kind, name] = /^repos\\/octo\\/hello\\/(git\\/ref\\/heads|git\\/matching-refs\\/tags|releases\\/tags)\\/(.+)$/.exec(positionals[0]) ?? unknown(positionals[0]);
  if (broken === kind) {
    console.error("error connecting to api.github.com");
    process.exit(1);
  }
  let answer;
  if (kind === "git/ref/heads") answer = heads[name] && { ref: "refs/heads/" + name, object: { sha: heads[name] } };
  if (kind === "releases/tags") answer = releases.includes(name) && { tag_name: name, html_url: "https://example.com/" + name };
  // GitHub finds every tag that starts with the name.
  if (kind === "git/matching-refs/tags") {
    answer = Object.entries(tags).filter(([tag]) => tag.startsWith(name)).map(([tag, sha]) => ({ ref: "refs/tags/" + tag, object: { sha } }));
  }
  if (!answer) {
    console.log(JSON.stringify({ message: "Not Found", status: "404" }));
    console.error("gh: Not Found (HTTP 404)");
    process.exit(1);
  }
  const jq = spawnSync("jq", ["-r", values.jq ?? "."], {
    input: JSON.stringify(answer), encoding: "utf8", env: ${JSON.stringify({ PATH: process.env.PATH, HOME: process.env.HOME })},
  });
  if (jq.status !== 0) unknown(jq.error?.message ?? jq.stderr);
  process.stdout.write(jq.stdout);
} else if (command === "release" && args[0] === "create") {
  const { values, positionals } = parseArgs({
    args: args.slice(1), allowPositionals: true, options: { target: string, title: string, "notes-file": string },
  });
  const { target, title } = values;
  const notes = readFileSync(values["notes-file"], "utf8");
  appendFileSync("../created", JSON.stringify({ tags: positionals, target, title, notes }) + "\\n");
} else unknown(process.argv.slice(2).join(" "));
`,
);
chmodSync(join(bin, "gh"), 0o755);

type Step = { uses?: string; with?: Record<string, string>; run?: string };
const { publish } = parse(readFileSync(".github/workflows/release.yml", "utf8")).jobs;

/** What GitHub would put in for the expressions of the publish job. */
const expressions: Record<string, string> = {
  "inputs.branch": BRANCH,
  "needs.plan.outputs.commit": PLANNED,
  "needs.plan.outputs.tag": TAG,
  "github.token": "not-a-token",
  "github.repository": REPO,
  "github.sha": WORKFLOW,
};
const fill = (value: unknown) =>
  String(value).replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, name: string) => {
    const filled = expressions[name];
    assert.ok(filled, `no value for ${name}`);
    return filled;
  });

type World = {
  heads?: Record<string, string>;
  tags?: Record<string, string>;
  /** Tags with a published release. */
  releases?: string[];
  /** The kind of request that doesn't reach GitHub. */
  broken?: string;
};

/** Runs the whole job, up to the first step that fails. */
function run({ heads = { [BRANCH]: PLANNED }, tags = {}, releases = [], broken }: World) {
  const dir = mkdtempSync(join(root, "run-"));
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  writeFileSync(join(dir, "created"), "");
  writeFileSync(join(dir, "world.json"), JSON.stringify({ heads: { main: WORKFLOW, ...heads }, tags, releases, broken }));
  const env: Record<string, string> = {
    PATH: bin,
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: REPO,
    GITHUB_SHA: WORKFLOW,
  };
  for (const [name, value] of Object.entries(publish.env)) env[name] = fill(value);

  let output = "";
  let status: number | null = 0;
  for (const step of publish.steps as Step[]) {
    if (step.uses) {
      assert.match(step.uses, /^actions\/download-artifact@/);
      const path = join(cwd, step.with!.path!);
      mkdirSync(path);
      writeFileSync(join(path, "title.txt"), "The title\n");
      writeFileSync(join(path, "notes.md"), "The notes\n");
      continue;
    }
    const script = join(dir, "step.sh");
    writeFileSync(script, fill(step.run));
    // How a runner starts a step that names no shell.
    const result = spawnSync("/bin/bash", ["-e", script], { cwd, env, encoding: "utf8" });
    assert.ifError(result.error);
    output += result.stdout + result.stderr;
    status = result.status;
    if (status !== 0) break;
  }
  assert.doesNotMatch(output, /unexpected gh call|command not found/);
  const created = readFileSync(join(dir, "created"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { status, output, created };
}

const release = { tags: [TAG], target: PLANNED, title: "The title", notes: "The notes\n" };
const stops = (world: World, message: RegExp) => {
  const { status, output, created } = run(world);
  assert.deepEqual(created, []);
  assert.notEqual(status, 0, output);
  assert.match(output, message);
};

test("no step of the publish job can be skipped, fail unnoticed or use another shell", () => {
  assert.equal(publish.if, undefined);
  assert.equal(publish["continue-on-error"], undefined);
  assert.equal(publish.defaults, undefined);
  for (const step of publish.steps as Step[]) {
    assert.deepEqual(Object.keys(step).sort(), step.uses ? ["uses", "with"] : ["name", "run"]);
  }
});

test("a new release is made from the planned commit", () => {
  const { status, output, created } = run({});
  assert.equal(status, 0, output);
  assert.deepEqual(created, [release]);
});

test("a tag that only starts the same is no conflict", () => {
  const { status, output, created } = run({ tags: { [`${TAG}0`]: OTHER, [`${TAG}-rc.1`]: OTHER } });
  assert.equal(status, 0, output);
  assert.deepEqual(created, [release]);
});

test("a branch that moved or is gone stops publication", () => {
  stops({ heads: { [BRANCH]: OTHER } }, new RegExp(`::error::${BRANCH} is now at ${OTHER}`));
  stops({ heads: {} }, /HTTP 404/);
});

test("a tag on another commit stops publication, with or without a release", () => {
  const conflict = new RegExp(`::error::${TAG} is on ${OTHER} already`);
  stops({ tags: { [TAG]: OTHER } }, conflict);
  stops({ tags: { [TAG]: OTHER }, releases: [TAG] }, conflict);
});

test("nothing is published when the branch or the tags can't be read", () => {
  stops({ broken: "git/ref/heads" }, /error connecting/);
  stops({ broken: "git/matching-refs/tags" }, /error connecting/);
});

test("a published release is left alone", () => {
  const { status, output, created } = run({ tags: { [TAG]: PLANNED }, releases: [TAG] });
  assert.equal(status, 0, output);
  assert.deepEqual(created, []);
  assert.match(output, /Published already/);
});

test("a tag on the planned commit without a release gets one", () => {
  const { status, output, created } = run({ tags: { [TAG]: PLANNED } });
  assert.equal(status, 0, output);
  assert.deepEqual(created, [release]);
});
