import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { decisionFromAnswer, projectOptions } from "../lib/decision.ts";

const PROJECTS = [
  {
    id: "proj_gogogo",
    name: "gogogo",
    kind: "standard",
    gitRemoteUrl: "https://github.com/calionta/gogogo.git",
    sources: [{ path: "/home/deploy/repos/gogogo", isDefault: true }],
  },
  {
    id: "proj_admin",
    name: "server-admin",
    kind: "standard",
    gitRemoteUrl: null,
    sources: [{ path: "/home/deploy/repos/server-admin", isDefault: true }],
  },
  {
    id: "proj_personal",
    name: "Personal",
    kind: "personal",
    gitRemoteUrl: null,
    sources: [{ path: "/home/deploy/personal", isDefault: true }],
  },
];

const defaultSettings = {
  baseUrl: "http://decision.test/typesafe/v1/",
  model: "jev-latest",
  apiKey: "test-key",
  threshold: 0.8,
  includePersonal: true,
  autoPick: false,
  projectInstructions: "Prefer the repo the prompt names.",
};

function systemOne(choice, confidence, probabilities = { gogogo: confidence, "server-admin": 1 - confidence }) {
  return new Response(
    JSON.stringify({
      answers: { project: { type: "choice", choice, confidence, probabilities } },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

async function setup({ settings = {}, projects = PROJECTS, respond = () => systemOne("gogogo", 0.93) } = {}) {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return respond(url, init);
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "project-router",
    settings: { ...defaultSettings, ...settings },
    sdk: {
      projects: {
        list: async ({ includePersonal } = {}) =>
          includePersonal === false ? projects.filter((p) => p.kind !== "personal") : projects,
      },
    },
  });
  await plugin(bb);
  return {
    harness,
    calls,
    async cleanup() {
      globalThis.fetch = originalFetch;
      await harness.dispose();
    },
  };
}

test("confident pick maps the model's label back to the project and sends the System One criteria", async (t) => {
  const env = await setup();
  t.after(() => env.cleanup());
  const result = await env.harness.behavior.callRpc("route", { text: "fix parse_duration in the gogogo endpoint" });

  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].url, "http://decision.test/typesafe/v1/systemone");
  assert.equal(env.calls[0].init.headers.authorization, "Bearer test-key");
  assert.equal(env.calls[0].body.model, "jev-latest");
  assert.equal(env.calls[0].body.state.prompt, "fix parse_duration in the gogogo endpoint");
  const question = env.calls[0].body.questions.project;
  assert.equal(question.type, "choice");
  assert.match(question.instructions, /Prefer the repo the prompt names\./);
  assert.deepEqual(Object.keys(question.criteria), ["gogogo", "server-admin", "Personal"]);
  assert.match(question.criteria.gogogo, /repos\/gogogo/);

  assert.equal(result.projectId, "proj_gogogo");
  assert.equal(result.projectName, "gogogo");
  assert.equal(result.confident, true);
  assert.equal(result.confidence, 0.93);
  assert.equal(result.threshold, 0.8);
  assert.equal(result.probabilities[0].projectId, "proj_gogogo");
  assert.equal(result.model, "jev-latest");
});

test("below the threshold the pick is returned but not confident", async (t) => {
  const env = await setup({ respond: () => systemOne("gogogo", 0.62, { gogogo: 0.62, "server-admin": 0.38 }) });
  t.after(() => env.cleanup());
  const result = await env.harness.behavior.callRpc("route", { text: "notes" });
  assert.equal(result.projectId, "proj_gogogo");
  assert.equal(result.confident, false);
  assert.equal(result.probabilities[1].name, "server-admin");
});

test("a label the plugin never offered is an error", async (t) => {
  const env = await setup({ respond: () => systemOne("ghost", 0.9, {}) });
  t.after(() => env.cleanup());
  await assert.rejects(
    env.harness.behavior.callRpc("route", { text: "hello" }),
    /unknown option "ghost"/,
  );
});

test("missing API key fails before calling the endpoint", async (t) => {
  const env = await setup({ settings: { apiKey: "" } });
  t.after(() => env.cleanup());
  await assert.rejects(
    env.harness.behavior.callRpc("route", { text: "hello" }),
    /bb plugin config project-router set apiKey/,
  );
  assert.equal(env.calls.length, 0);
});

test("HTTP errors are reported with their status and body", async (t) => {
  const env = await setup({
    respond: () => new Response("system cpu overloaded", { status: 503 }),
  });
  t.after(() => env.cleanup());
  await assert.rejects(
    env.harness.behavior.callRpc("route", { text: "hello" }),
    /HTTP 503: system cpu overloaded/,
  );
});

test("a single project needs no model call", async (t) => {
  const env = await setup({
    projects: [PROJECTS[0]],
    settings: { includePersonal: false },
  });
  t.after(() => env.cleanup());
  const result = await env.harness.behavior.callRpc("route", { text: "anything" });
  assert.equal(env.calls.length, 0);
  assert.equal(result.projectId, "proj_gogogo");
  assert.equal(result.confident, true);
});

test("excluding Personal drops it from the criteria", async (t) => {
  const env = await setup({ settings: { includePersonal: false } });
  t.after(() => env.cleanup());
  await env.harness.behavior.callRpc("route", { text: "x" });
  assert.deepEqual(Object.keys(env.calls[0].body.questions.project.criteria), ["gogogo", "server-admin"]);
});

test("CLI dry-run prints the pick, threshold verdict and probabilities; --json emits the decision", async (t) => {
  const env = await setup();
  t.after(() => env.cleanup());

  const text = await env.harness.runCli(["route", "fix", "parse_duration"]);
  assert.equal(text.exitCode, 0);
  assert.match(text.stdout, /Picked: gogogo \(proj_gogogo\)/);
  assert.match(text.stdout, /Confidence: 0\.93 \(threshold 0\.8 → sets the picker\)/);
  assert.match(text.stdout, /0\.93 {2}gogogo \(proj_gogogo\)/);
  assert.equal(env.calls[0].body.state.prompt, "fix parse_duration");

  const json = await env.harness.runCli(["route", "--json", "hello"]);
  assert.equal(json.exitCode, 0);
  assert.equal(JSON.parse(json.stdout).projectId, "proj_gogogo");
});

test("CLI dry-run says NOT set below the threshold", async (t) => {
  const env = await setup({ respond: () => systemOne("gogogo", 0.31, { gogogo: 0.31 }) });
  t.after(() => env.cleanup());
  const result = await env.harness.runCli(["route", "uncertain prompt"]);
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /NOT set: shown for the user to apply/);
});

test("duplicate project names get unique labels; Personal is described as no project", () => {
  const options = projectOptions([
    PROJECTS[0],
    { ...PROJECTS[0], id: "proj_dup" },
    PROJECTS[2],
  ]);
  assert.deepEqual(options.map((o) => o.label), ["gogogo", "gogogo (2)", "Personal"]);
  assert.match(options[2].description, /does not work in a project/);
});

test("an answer probability missing from the model is zero", () => {
  const decision = decisionFromAnswer(
    { type: "choice", choice: "gogogo", confidence: 0.9 },
    projectOptions(PROJECTS),
    0.8,
    "jev-latest",
    5,
  );
  assert.equal(decision.probabilities.find((p) => p.projectId === "proj_admin").probability, 0);
});

test("config RPC reports autoPick, threshold and the personal project even without an API key", async (t) => {
  const env = await setup({ settings: { apiKey: "", autoPick: true } });
  t.after(() => env.cleanup());
  const config = await env.harness.behavior.callRpc("config", {});
  assert.deepEqual(config, { autoPick: true, threshold: 0.8, personalProjectId: "proj_personal" });
  assert.equal(env.calls.length, 0);
});

test("config RPC defaults autoPick to off and reports no personal project when it is absent", async (t) => {
  const env = await setup({ projects: PROJECTS.filter((p) => p.kind !== "personal") });
  t.after(() => env.cleanup());
  const config = await env.harness.behavior.callRpc("config", {});
  assert.deepEqual(config, { autoPick: false, threshold: 0.8, personalProjectId: null });
});
