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
const STATUSES = [
  "success", "failure", "cancelled", "timed_out", "action_required", "startup_failure", "in_progress", "queued", "pending", "requested", "waiting",
];
const REPO = "repos/octo/hello/actions";
const FAILED = "2026-03-05T00:00:00Z";
const pages = (all: Run[] = []) => {
  const runs = [...all];
  const result = [];
  do result.push({ workflow_runs: runs.splice(0, 100) });
  while (runs.length > 0);
  return result;
};
const mail = (completed_at: string, { conclusion = "success", workflow = "5, docs (web)", step = "Send the mail" } = {}) => ({
  jobs: [{ name: `notify / mail (${workflow})`, started_at: completed_at, completed_at, steps: [{ name: step, conclusion }] }],
});
const run = (id: number, updated_at: string, more: Partial<Run> = {}): Run => ({
  id, updated_at, event: "push", run_attempt: 1, ...more,
});

function send({ watched = {}, callers = {}, jobs = {}, attempts = {}, since = "2025-12-29T00:00:00Z" }: World) {
  const answers: Record<string, unknown> = { [`${REPO}/runs/1001`]: { workflow_id: 9 }, [`${REPO}/runs/1001/jobs?filter=all&per_page=100`]: { jobs: [] } };
  for (const status of STATUSES) {
    answers[`${REPO}/workflows/9/runs?status=${status}&per_page=50`] = { workflow_runs: callers[status] ?? [] };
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

// A mail on March 1. Whatever passed since then can be from December 25 on.
const mailed = { callers: { success: [{ id: 901 }] }, jobs: { 901: mail("2026-03-01T00:00:00Z") }, since: "2025-12-25T00:00:00Z" };

test("sends for the first failure", () => {
  assert.equal(send({}), "result=send");
});

test("stays quiet after a mail, until the workflow has passed", () => {
  assert.equal(send(mailed), "result=quiet");
  assert.equal(send({ ...mailed, watched: { success: [run(70, "2026-02-28T00:00:00Z")] } }), "result=quiet");
  assert.equal(send({ ...mailed, watched: { success: [run(70, "2026-03-02T00:00:00Z")] } }), "result=send");
});

test("finds the mail in a run that failed, still runs or waits", () => {
  for (const status of STATUSES) {
    assert.equal(send({ ...mailed, callers: { [status]: [{ id: 901 }] } }), "result=quiet", status);
  }
});

test("goes on from the newest mark, also if that run stayed quiet", () => {
  const callers = { success: [{ id: 902 }, { id: 901 }] };
  // It started on March 3 and took an hour.
  const quiet = {
    jobs: [{
      name: "notify / mail (5, docs (web))",
      started_at: "2026-03-03T00:00:00Z",
      completed_at: "2026-03-03T01:00:00Z",
      steps: [{ name: "Send the mail", conclusion: "skipped" }, { name: "Stay quiet", conclusion: "success" }],
    }],
  };
  // Run 901 isn't looked at: the stand-in has no answer for it.
  const world = { callers, jobs: { 902: quiet }, since: "2025-12-27T00:00:00Z" };
  assert.equal(send(world), "result=quiet");
  assert.equal(send({ ...world, watched: { success: [run(70, "2026-03-03T00:30:00Z")] } }), "result=send");
});

test("a pass while the mail was being sent counts", () => {
  const sent = mail("2026-03-01T00:00:10Z");
  sent.jobs[0]!.started_at = "2026-03-01T00:00:00Z";
  assert.equal(
    send({ ...mailed, jobs: { 901: sent }, watched: { success: [run(70, "2026-03-01T00:00:05Z")] } }),
    "result=send",
  );
});

test("goes further back when a run left no mark", () => {
  assert.equal(
    send({ ...mailed, callers: { success: [{ id: 901 }], failure: [{ id: 902 }] },
      jobs: { ...mailed.jobs, 902: mail("2026-03-03T00:00:00Z", { conclusion: "failure" }) } }),
    "result=quiet",
  );
});

test("sends when there is no mark in the last 50 runs", () => {
  const callers = Array.from({ length: 50 }, (_, n) => ({ id: 1002 + n }));
  const jobs = Object.fromEntries(callers.map(({ id }) => [id, { jobs: [] }]));
  assert.equal(send({ callers: { failure: callers }, jobs }), "result=send");
  // A repeated run still finds its own mark behind them.
  assert.equal(
    send({ ...mailed, callers: { failure: callers }, jobs: { ...jobs, 1001: mail("2026-03-01T00:00:00Z") } }),
    "result=quiet",
  );
});

test("sees a pass in a run that couldn't even start when it was repeated", () => {
  assert.equal(
    send({
      ...mailed,
      watched: { startup_failure: [run(801, FAILED, { conclusion: "startup_failure", run_attempt: 3 })] },
      attempts: {
        "801/attempts/1": { conclusion: "failure", updated_at: "2026-03-01T00:00:00Z" },
        "801/attempts/2": { conclusion: "success", updated_at: "2026-03-03T00:00:00Z" },
      },
    }),
    "result=send",
  );
});

test("a mail that failed, a test mail or one about another workflow doesn't count", () => {
  assert.equal(
    send({
      callers: { success: [{ id: 901 }, { id: 902 }, { id: 903 }] },
      jobs: {
        901: mail("2026-03-01T00:00:00Z", { conclusion: "failure" }),
        902: { jobs: [{ name: "notify / test mail", completed_at: "2026-03-01T00:00:00Z", steps: [{ name: "Send a test mail", conclusion: "success" }] }] },
        903: mail("2026-03-01T00:00:00Z", { workflow: "15, docs (web)" }),
      },
    }),
    "result=send",
  );
});

test("an earlier attempt of the same run counts", () => {
  assert.equal(send({ ...mailed, callers: {}, jobs: { 1001: mail("2026-03-01T00:00:00Z") } }), "result=quiet");
});

test("stays quiet when a mail went out or the workflow passed after the failure", () => {
  assert.equal(send({ ...mailed, jobs: { 901: mail("2026-03-06T00:00:00Z") } }), "result=nothing");
  assert.equal(send({ watched: { success: [run(70, "2026-03-06T00:00:00Z")] } }), "result=nothing");
});

test("a pull request that passed doesn't count", () => {
  assert.equal(
    send({ ...mailed, watched: { success: [run(70, "2026-03-02T00:00:00Z", { event: "pull_request" })] } }),
    "result=quiet",
  );
});

test("an old run that passed when it was repeated counts, also on a later page", () => {
  const older = Array.from({ length: 100 }, (_, n) => run(100 + n, "2026-02-20T00:00:00Z"));
  assert.equal(
    send({ ...mailed, watched: { success: [...older, run(70, "2026-03-02T00:00:00Z", { run_attempt: 2 })] } }),
    "result=send",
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
  assert.equal(send(world("2026-03-02T00:00:00Z")), "result=send");
  assert.equal(send(world("2026-02-28T12:00:00Z")), "result=quiet");
});

test("a pass counts while that run is being repeated", () => {
  assert.equal(
    send({
      ...mailed,
      watched: { queued: [run(70, "2026-03-03T00:00:00Z", { run_attempt: 2 })] },
      attempts: { "70/attempts/1": { conclusion: "success", updated_at: "2026-03-02T00:00:00Z" } },
    }),
    "result=send",
  );
});

test("a hidden pass after the failure counts even if there is an older one", () => {
  assert.equal(
    send({
      ...mailed,
      watched: {
        success: [run(71, "2026-03-02T00:00:00Z")],
        failure: [run(70, "2026-03-07T00:00:00Z", { run_attempt: 2 })],
      },
      attempts: { "70/attempts/1": { conclusion: "success", updated_at: "2026-03-06T00:00:00Z" } },
    }),
    "result=nothing",
  );
});

test("the names that streak.sh looks for are in the workflow", () => {
  const workflow = readFileSync(".github/workflows/workflow-failed.yml", "utf8");
  assert.ok(workflow.includes("format('mail ({0}, {1})', github.event.workflow_run.workflow_id, github.event.workflow_run.name)"));
  assert.ok(workflow.includes("- name: Send the mail\n"));
  assert.ok(workflow.includes("- name: Stay quiet\n"));
});

test("a check that breaks doesn't keep the mail back", () => {
  const output = join(dir, "output");
  writeFileSync(join(dir, "answers.json"), JSON.stringify({ answers: {} }));
  writeFileSync(output, "");
  const { status } = spawnSync("bash", ["streak/streak.sh"], {
    env: {
      PATH: `${dir}:${process.env.PATH}`, ANSWERS: join(dir, "answers.json"), GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: "octo/hello", GITHUB_RUN_ID: "1001", WORKFLOW_ID: "5", BRANCH: "main", FAILED_AT: FAILED,
    },
  });
  assert.notEqual(status, 0);
  assert.equal(readFileSync(output, "utf8"), "");
  // Then the workflow goes on, and only these two answers stop the mail.
  const workflow = readFileSync(".github/workflows/workflow-failed.yml", "utf8");
  assert.ok(workflow.includes("continue-on-error: true"));
  assert.ok(workflow.includes(`!contains(fromJSON('["quiet", "nothing"]'), steps.streak.outputs.result)`));
});
