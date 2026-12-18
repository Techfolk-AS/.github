import { expect, mock, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";

const workflow = parse(await readFile(
  new URL("../.github/workflows/grype.yml", import.meta.url), "utf8",
));
const recovery = workflow.jobs["notify-recovery"];
const script = recovery.steps.find((step: { id?: string }) => step.id === "recovery").with.script;
const execute = new Function("github", "context", "core", `return (async () => {\n${script}\n})()`);

type Run = { id: number; run_number: number; run_attempt: number; conclusion: string };
const run = (number: number, conclusion: string): Run => ({
  id: number + 90,
  run_number: number,
  run_attempt: 1,
  conclusion,
});

async function checkRecovery(
  pages: readonly (readonly Run[])[],
  attempt = 1,
  previousAttempt = "failure",
  previousJobs = [{ name: "Scan: techbox", conclusion: "failure" }],
) {
  const outputs: Record<string, unknown> = {};
  const getWorkflowRun = mock(async () => ({ data: {
    workflow_id: 42,
    head_branch: "main",
    run_number: 10,
    run_attempt: attempt,
  } }));
  const getWorkflowRunAttempt = mock(async () => ({ data: {
    ...run(10, previousAttempt),
    run_attempt: attempt - 1,
  } }));
  const listWorkflowRuns = mock();
  const listJobsForWorkflowRunAttempt = mock();
  const iterator = mock(async function* () {
    for (const data of pages) yield { data };
  });
  const paginate = Object.assign(mock(async () => previousJobs), { iterator });
  await execute({
    rest: { actions: { getWorkflowRun, getWorkflowRunAttempt, listWorkflowRuns, listJobsForWorkflowRunAttempt } },
    paginate,
  }, {
    repo: { owner: "Techfolk-AS", repo: ".github" },
    runId: 100,
  }, {
    setOutput: (name: string, value: unknown) => { outputs[name] = value; },
  });
  return { outputs, getWorkflowRunAttempt, listWorkflowRuns, listJobsForWorkflowRunAttempt, iterator, paginate };
}

test.each([
  { history: [], recovered: false, name: "first run" },
  { history: [run(9, "failure")], recovered: true, name: "one failure" },
  { history: [run(9, "failure"), run(8, "failure")], recovered: true, name: "repeated failures" },
  { history: [run(9, "success"), run(8, "failure")], recovered: false, name: "already recovered" },
  { history: [run(9, "success")], recovered: false, name: "consecutive successes" },
  { history: [run(9, "cancelled")], recovered: false, name: "cancelled scan" },
])("recovery notification: $name", async ({ history, recovered }) => {
  expect((await checkRecovery([history])).outputs.recovered).toBe(recovered);
});

test("checks the same workflow and branch, ignoring newer runs and paginating", async () => {
  const result = await checkRecovery([
    [run(12, "success"), run(11, "success"), run(10, "success")],
    [run(9, "failure")],
  ]);
  expect(result.outputs.recovered).toBe(true);
  expect(result.iterator).toHaveBeenCalledWith(result.listWorkflowRuns, {
    owner: "Techfolk-AS", repo: ".github", workflow_id: 42,
    branch: "main", status: "completed", per_page: 100,
  });
  expect(result.paginate).toHaveBeenCalledWith(result.listJobsForWorkflowRunAttempt, {
    owner: "Techfolk-AS", repo: ".github", run_id: 99, attempt_number: 1, per_page: 100,
  });
});

test.each(["failure", "success", "cancelled"])("rerun after a %s attempt", async (previous) => {
  const result = await checkRecovery([[run(9, "failure")]], 3, previous);
  expect(result.outputs.recovered).toBe(previous === "failure");
  expect(result.getWorkflowRunAttempt).toHaveBeenCalledWith({
    owner: "Techfolk-AS", repo: ".github", run_id: 100, attempt_number: 2,
  });
  expect(result.iterator).not.toHaveBeenCalled();
  if (previous === "failure") {
    expect(result.paginate).toHaveBeenCalledWith(result.listJobsForWorkflowRunAttempt, {
      owner: "Techfolk-AS", repo: ".github", run_id: 100, attempt_number: 2, per_page: 100,
    });
  }
});

test.each([1, 2])("notification-only failure does not trigger recovery on attempt %i", async (attempt) => {
  const { outputs } = await checkRecovery([[run(9, "failure")]], attempt, "failure", [
    { name: "Scan: techbox", conclusion: "success" },
    { name: "Notify on recovery", conclusion: "failure" },
  ]);
  expect(outputs.recovered).toBe(false);
});

test("recovery also covers a previous failure to list repositories", async () => {
  const { outputs } = await checkRecovery([[run(9, "failure")]], 1, "failure", [
    { name: "List org repos", conclusion: "failure" },
  ]);
  expect(outputs.recovered).toBe(true);
});

test("a history API error fails the check without reporting recovery", async () => {
  const setOutput = mock();
  await expect(execute({ rest: { actions: {
    getWorkflowRun: async () => { throw new Error("API unavailable"); },
  } } }, {}, { setOutput })).rejects.toThrow("API unavailable");
  expect(setOutput).not.toHaveBeenCalled();
});

test("only successful scans can send the Norwegian recovery notification", () => {
  expect(recovery.needs).toEqual(["list-repos", "scan"]);
  expect(recovery.if).toBe("success()");
  const notification = recovery.steps.find((step: { uses?: string }) =>
    step.uses?.startsWith("slackapi/"));
  expect(notification.if).toBe("steps.recovery.outputs.recovered == 'true'");
  expect(notification.with.payload).toContain("Alle sårbarheter er utbedret");
});
