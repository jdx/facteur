// Runs streak.sh with a stand-in for `gh` that answers from a table.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "facteur-"));
after(() => rmSync(dir, { recursive: true }));
writeFileSync(
  join(dir, "gh"),
  `#!/usr/bin/env node
const { answers } = JSON.parse(require("fs").readFileSync(process.env.ANSWERS, "utf8"));
const path = process.argv.at(-1);
if (!(path in answers)) { console.error("unexpected: " + path); process.exit(1); }
for (const page of [answers[path]].flat()) console.log(JSON.stringify(page));
`,
);
chmodSync(join(dir, "gh"), 0o755);

type Run = { id: number; event?: string; conclusion?: string; updated_at?: string; run_attempt?: number };
type World = {
  /** Runs of the workflow that failed, by status. */
  watched?: Record<string, Run[]>;
  /** Runs that called workflow-failed.yml, by status. */
  callers?: Record<string, Run[]>;
  jobs?: Record<number, unknown>;
  attempts?: Record<string, unknown>;
  /** The date from which runs have to be looked at. */
  since?: string;
};
const REPO = "repos/octo/hello/actions";
const FAILED = "2026-03-05T00:00:00Z";
const pages = (all: Run[] = []) => {
  const runs = [...all];
  const result = [];
  do result.push({ workflow_runs: runs.splice(0, 100) });
  while (runs.length > 0);
  return result;
};
const mail = (completed_at: string, { conclusion = "success", workflow = "docs (web), 5", step = "Send the mail" } = {}) => ({
  jobs: [{ name: `notify / mail (${workflow})`, completed_at, steps: [{ name: step, conclusion }] }],
});
const run = (id: number, updated_at: string, more: Partial<Run> = {}): Run => ({
  id, updated_at, event: "push", run_attempt: 1, ...more,
});

function send({ watched = {}, callers = {}, jobs = {}, attempts = {}, since = "2026-02-02T00:00:00Z" }: World) {
  const answers: Record<string, unknown> = { [`${REPO}/runs/1001`]: { workflow_id: 9 }, [`${REPO}/runs/1001/jobs?filter=all&per_page=100`]: { jobs: [] } };
  for (const status of ["success", "failure", "cancelled", "in_progress"]) {
    answers[`${REPO}/workflows/9/runs?status=${status}&per_page=100`] = pages(callers[status]);
  }
  for (const status of ["success", "failure", "cancelled", "timed_out"]) {
    const query = `branch=feat%2Fx&created=${encodeURIComponent(`>=${since}`)}&per_page=100`;
    answers[`${REPO}/workflows/5/runs?status=${status}&${query}`] = pages(watched[status]);
  }
  for (const [id, value] of Object.entries(jobs)) answers[`${REPO}/runs/${id}/jobs?filter=all&per_page=100`] = value;
  for (const [path, value] of Object.entries(attempts)) answers[`${REPO}/runs/${path}`] = value;

  const table = join(dir, "answers.json");
  const output = join(dir, "output");
  writeFileSync(table, JSON.stringify({ answers }));
  writeFileSync(output, "");
  const { status, stderr } = spawnSync("bash", ["streak/streak.sh"], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      ANSWERS: table,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: "octo/hello",
      GITHUB_RUN_ID: "1001",
      WORKFLOW_ID: "5",
      BRANCH: "feat/x",
      FAILED_AT: FAILED,
    },
  });
  assert.equal(status, 0, stderr);
  // A command that fails inside <(...) doesn't stop the script.
  assert.equal(stderr, "");
  return readFileSync(output, "utf8").trim();
}

// A mail on March 1. Whatever passed since then can be from January 29 on.
const mailed = { callers: { success: [{ id: 901 }] }, jobs: { 901: mail("2026-03-01T00:00:00Z") }, since: "2026-01-29T00:00:00Z" };

test("sends for the first failure", () => {
  assert.equal(send({}), "send=true");
});

test("stays quiet after a mail, until the workflow has passed", () => {
  assert.equal(send(mailed), "send=false");
  assert.equal(send({ ...mailed, watched: { success: [run(70, "2026-02-28T00:00:00Z")] } }), "send=false");
  assert.equal(send({ ...mailed, watched: { success: [run(70, "2026-03-02T00:00:00Z")] } }), "send=true");
});

test("finds the mail on a later page, and in a run that failed or still runs", () => {
  const many = Array.from({ length: 100 }, (_, n) => ({ id: 902 + n }));
  const none = Object.fromEntries(many.map(({ id }) => [id, { jobs: [] }]));
  assert.equal(
    send({ ...mailed, callers: { success: [...many.slice(0, 5), { id: 901 }] }, jobs: { ...none, ...mailed.jobs } }),
    "send=false",
  );
  assert.equal(send({ ...mailed, callers: { in_progress: [{ id: 901 }] } }), "send=false");
  assert.equal(send({ ...mailed, callers: { failure: [{ id: 901 }] } }), "send=false");
});

test("a mail that failed, a test mail or one about another workflow doesn't count", () => {
  assert.equal(
    send({
      callers: { success: [{ id: 901 }, { id: 902 }, { id: 903 }] },
      jobs: {
        901: mail("2026-03-01T00:00:00Z", { conclusion: "failure" }),
        902: { jobs: [{ name: "notify / test mail", completed_at: "2026-03-01T00:00:00Z", steps: [{ name: "Send a test mail", conclusion: "success" }] }] },
        903: mail("2026-03-01T00:00:00Z", { workflow: "docs (web), 15" }),
      },
    }),
    "send=true",
  );
});

test("an earlier attempt of the same run counts", () => {
  assert.equal(send({ ...mailed, callers: {}, jobs: { 1001: mail("2026-03-01T00:00:00Z") } }), "send=false");
});

test("stays quiet when a mail went out or the workflow passed after the failure", () => {
  assert.equal(send({ ...mailed, jobs: { 901: mail("2026-03-06T00:00:00Z") } }), "send=false");
  assert.equal(send({ watched: { success: [run(70, "2026-03-06T00:00:00Z")] } }), "send=false");
});

test("a pull request that passed doesn't count", () => {
  assert.equal(
    send({ ...mailed, watched: { success: [run(70, "2026-03-02T00:00:00Z", { event: "pull_request" })] } }),
    "send=false",
  );
});

test("an old run that passed when it was repeated counts, also on a later page", () => {
  const older = Array.from({ length: 100 }, (_, n) => run(100 + n, "2026-02-20T00:00:00Z"));
  assert.equal(
    send({ ...mailed, watched: { success: [...older, run(70, "2026-03-02T00:00:00Z", { run_attempt: 2 })] } }),
    "send=true",
  );
});

test("a pass counts even if that run failed when it was repeated", () => {
  const failed = run(70, "2026-03-03T00:00:00Z", { run_attempt: 3 });
  const world = (passedAt: string) => ({
    ...mailed,
    watched: { failure: [failed] },
    attempts: {
      "70/attempts/1": { conclusion: "failure", updated_at: "2026-02-28T00:00:00Z" },
      "70/attempts/2": { conclusion: "success", updated_at: passedAt },
    },
  });
  assert.equal(send(world("2026-03-02T00:00:00Z")), "send=true");
  assert.equal(send(world("2026-02-28T12:00:00Z")), "send=false");
});

test("the names that streak.sh looks for are in the workflow", () => {
  const workflow = readFileSync(".github/workflows/workflow-failed.yml", "utf8");
  assert.ok(workflow.includes("format('mail ({0}, {1})', github.event.workflow_run.name, github.event.workflow_run.workflow_id)"));
  assert.ok(workflow.includes("- name: Send the mail\n"));
});
