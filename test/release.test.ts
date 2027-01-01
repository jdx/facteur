import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { isDue, nextVersion } from "../scripts/release.ts";

const commit = (subject: string, body = "") => ({ subject, body });

test("the version follows from the commits", () => {
  const fix = commit("fix: a");
  const feat = commit("feat(cli): b");
  assert.equal(nextVersion(undefined, [feat]), "0.1.0");
  assert.equal(nextVersion("0.1.0", [fix, feat]), "0.1.1");
  assert.equal(nextVersion("0.1.4", [feat, commit("fix(cli)!: c")]), "0.2.0");
  assert.equal(nextVersion("0.1.4", [commit("fix: c", "Text\n\nBREAKING CHANGE: d")]), "0.2.0");
  assert.equal(nextVersion("1.2.3", [commit("docs: a")]), "1.2.4");
  assert.equal(nextVersion("1.2.3", [fix, feat]), "1.3.0");
  assert.equal(nextVersion("1.2.3", [commit("feat!: a")]), "2.0.0");
});

test("a release is due after a week with a change that matters, but never the first one", () => {
  const now = Date.now();
  const daysAgo = (days: number) => now - days * 86_400_000;
  assert.equal(isDue(undefined, [commit("feat: a")], now), false);
  assert.equal(isDue(daysAgo(6), [commit("feat: a")], now), false);
  assert.equal(isDue(daysAgo(7), [commit("docs: a"), commit("chore(deps): b")], now), false);
  assert.equal(isDue(daysAgo(7), [commit("docs: a"), commit("fix: b")], now), true);
});

test("prepare sets the version in a real repository, and does nothing without changes", () => {
  const folder = mkdtempSync(join(tmpdir(), "facteur-"));
  const file = (name: string) => join(folder, name);
  const notes = file("notes.txt");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: folder });
  const prepare = () => {
    writeFileSync(file("version.txt"), "");
    const env = { ...process.env, COMMUNIQUE_VERSION_FILE: file("version.txt"), COMMUNIQUE_NOTES_FILE: notes };
    execFileSync(process.execPath, [resolve("scripts/release.ts"), "prepare"], { cwd: folder, env });
    return readFileSync(file("version.txt"), "utf8");
  };
  git("init", "-q", "-b", "main");
  writeFileSync(file("package.json"), JSON.stringify({ name: "x", version: "0.0.0" }));
  git("add", "package.json");
  git("commit", "-qm", "feat: start");
  assert.equal(prepare(), "0.1.0\n");
  assert.equal(readFileSync(notes, "utf8"), "- feat: start\n");
  assert.equal(readFileSync(file("package.json"), "utf8"), '{\n  "name": "x",\n  "version": "0.1.0"\n}\n');

  git("commit", "-qam", "chore: release v0.1.0");
  git("tag", "v0.1.0");
  assert.equal(prepare(), "");
  git("commit", "-q", "--allow-empty", "-m", "chore: merge v0.1.0 into main");
  assert.equal(prepare(), "");
  git("commit", "-q", "--allow-empty", "-m", "fix: a");
  assert.equal(prepare(), "0.1.1\n");
});

type Step = { uses?: string; with?: Record<string, string>; run?: string };
type Job = {
  permissions?: Record<string, string> | string;
  environment?: string | { name: string };
  env?: Record<string, string>;
  steps: Step[];
};
const workflow = parse(readFileSync(".github/workflows/release.yml", "utf8"));
const jobs: Record<string, Job> = workflow.jobs;
const action = (job: string, name: string) => {
  const steps = jobs[job]!.steps.filter((step) => step.uses?.startsWith(name + "@"));
  assert.equal(steps.length, 1, name);
  return steps[0]!.with;
};

test("only the finish job can ask Octroi for a merge token", () => {
  assert.equal(action("finish", "jdx/octroi")?.rule, "release-finish-main");
  assert.equal(jobs.finish!.environment, "octroi");
  for (const [name, job] of Object.entries(jobs)) {
    if (name !== "finish") assert.doesNotMatch(JSON.stringify(job), /octroi/i, name);
  }
});

test("only the release environment can publish the tested commit", () => {
  assert.deepEqual(workflow.permissions, {});
  for (const [name, job] of Object.entries(jobs)) {
    const permissions = job.permissions ?? workflow.permissions;
    const writable = permissions === "write-all" || permissions.contents === "write";
    assert.equal(writable, name === "publish", name);
  }
  const publish = jobs.publish!;
  assert.equal(publish.environment, "release");
  assert.ok(publish.steps.some((step) => /^ *gh release create "\$TAG" --target "\$COMMIT"/m.test(step.run ?? "")));

  const sha = "${{ needs.plan.outputs.commit }}";
  assert.equal(action("test", "actions/checkout")?.ref, sha);
  assert.equal(action("notes", "jdx/communique/release-notes")?.commit, sha);
  assert.equal(action("review", "jdx/communique/release-review")?.commit, sha);
  assert.equal(publish.env?.COMMIT, sha);
  assert.equal(action("finish", "actions/checkout")?.ref, sha);
  assert.equal(action("finish", "jdx/communique/release-finish")?.["tested-commit"], sha);
});
