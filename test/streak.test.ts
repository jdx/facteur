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

type Answers = Record<string, unknown>;
const REPO = "repos/octo/hello/actions";
const passedRuns = (page = 1) => `${REPO}/workflows/5/runs?branch=main&status=success&per_page=100&page=${page}`;
const mailRuns = (since = "") =>
  `${REPO}/workflows/9/runs?status=completed&per_page=100${since && `&created=%3E${encodeURIComponent(since)}`}`;
const jobsOf = (id: number) => `${REPO}/runs/${id}/jobs?filter=all&per_page=100`;
const mailed = (conclusion = "success", workflow = "docs (web)", step = "Send the mail") => ({
  jobs: [{ name: `notify / mail (${workflow})`, steps: [{ name: step, conclusion }] }],
});
const nothing = { jobs: [] };
const passed = (updated_at: string, event = "push") => ({ workflow_runs: [{ event, updated_at }] });

function send(answers: Answers, env: Record<string, string> = {}) {
  const table = join(dir, "answers.json");
  const output = join(dir, "output");
  writeFileSync(
    table,
    JSON.stringify({
      answers: {
        [passedRuns()]: { workflow_runs: [] },
        [`${REPO}/runs/1001`]: { workflow_id: 9 },
        [mailRuns()]: { workflow_runs: [] },
        [jobsOf(1001)]: nothing,
        ...answers,
      },
    }),
  );
  writeFileSync(output, "");
  const { status, stderr } = spawnSync("bash", ["streak/streak.sh"], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      ANSWERS: table,
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: "octo/hello",
      GITHUB_RUN_ID: "1001",
      WORKFLOW: "docs (web)",
      WORKFLOW_ID: "5",
      BRANCH: "main",
      FAILED_AT: "2026-01-05T00:00:00Z",
      RUN_ID: "77",
      ATTEMPT: "1",
      ...env,
    },
  });
  assert.equal(status, 0, stderr);
  return readFileSync(output, "utf8").trim();
}

const PASSED = "2026-01-02T00:00:00Z";

test("sends for the first failure", () => {
  assert.equal(send({}), "send=true");
});

test("sends for the first failure since the workflow passed", () => {
  assert.equal(
    send({ [passedRuns()]: passed(PASSED), [mailRuns(PASSED)]: { workflow_runs: [] } }),
    "send=true",
  );
});

test("stays quiet after a mail, also one on a later page", () => {
  const pages = [
    { workflow_runs: [{ id: 900, conclusion: "skipped" }] },
    { workflow_runs: [{ id: 901, conclusion: "success" }] },
  ];
  assert.equal(
    send({ [passedRuns()]: passed(PASSED), [mailRuns(PASSED)]: pages, [jobsOf(901)]: [nothing, mailed()] }),
    "send=false",
  );
});

test("a mail that failed, a test mail or one about another workflow doesn't count", () => {
  const runs = [901, 902, 903].map((id) => ({ id, conclusion: "success" }));
  assert.equal(
    send({
      [mailRuns()]: { workflow_runs: runs },
      [jobsOf(901)]: mailed("failure"),
      [jobsOf(902)]: { jobs: [{ name: "notify / test mail", steps: [{ name: "Send a test mail", conclusion: "success" }] }] },
      [jobsOf(903)]: mailed("success", "docs"),
    }),
    "send=true",
  );
});

test("an earlier attempt of the same run counts", () => {
  assert.equal(send({ [jobsOf(1001)]: mailed() }), "send=false");
});

test("stays quiet when the workflow has passed since the failure", () => {
  assert.equal(send({ [passedRuns()]: passed("2026-01-06T00:00:00Z") }), "send=false");
});

test("a pull request that passed doesn't count", () => {
  assert.equal(send({ [passedRuns()]: passed("2026-01-06T00:00:00Z", "pull_request") }), "send=true");
});

test("looks further back when a page only has pull requests", () => {
  const pulls = { workflow_runs: Array(100).fill({ event: "pull_request", updated_at: "2026-01-06T00:00:00Z" }) };
  assert.equal(
    send({ [passedRuns()]: pulls, [passedRuns(2)]: passed("2026-01-06T00:00:00Z") }),
    "send=false",
  );
});

test("an earlier attempt that passed ends the streak", () => {
  assert.equal(
    send(
      {
        [`${REPO}/runs/77/attempts/1`]: { conclusion: "success", updated_at: PASSED },
        [`${REPO}/runs/77/attempts/2`]: { conclusion: "failure", updated_at: "2026-01-03T00:00:00Z" },
        [mailRuns(PASSED)]: { workflow_runs: [] },
      },
      { ATTEMPT: "3" },
    ),
    "send=true",
  );
});

test("the names that streak.sh looks for are in the workflow", () => {
  const workflow = readFileSync(".github/workflows/workflow-failed.yml", "utf8");
  assert.ok(workflow.includes("format('mail ({0})', github.event.workflow_run.name)"));
  assert.ok(workflow.includes("- name: Send the mail\n"));
});
