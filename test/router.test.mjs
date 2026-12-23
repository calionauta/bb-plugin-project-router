import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { dedupeOptionLabels, localRepoOptions, projectOptions, readmeSummary } from "../lib/decision.ts";
import { routeDelayMs } from "../lib/utils.ts";

const PROJECTS = [
  {
    id: "proj_gogogo",
    name: "gogogo",
    kind: "plugin",
    gitRemoteUrl: "https://github.com/calionauta/gogogo.git",
    sources: [{ path: "/repos/gogogo", isDefault: true, hostId: "host_gogogo" }],
  },
  {
    id: "proj_admin",
    name: "server-admin",
    kind: "plugin",
    gitRemoteUrl: "https://github.com/calionauta/server-blueprint.git",
    sources: [{ path: "/repos/server-blueprint", isDefault: true, hostId: "host_admin" }],
  },
  { id: "proj_personal", name: "Personal", kind: "personal", gitRemoteUrl: null, sources: [{ path: "/repos/personal", isDefault: true, hostId: "host_gogogo" }] },
];

const READMES = {
  "/repos/gogogo/README.md":
    "# gogogo\n\n[![Build](badge.svg)](https://ci)\n\n**An agent-native product foundation in Go.** [docs](https://docs.gogogo.dev)\n\n```sh\nsecret code sample\n```\n",
  "/repos/server-blueprint/README.md": "Server blueprint: the host's agents, services and skills.",
  "/work/private/novo-projeto/README.md": "# Novo Projeto\n\n[![badge](x.svg)](y)\n\nA tiny CLI for invoices and billing.",
};

const LOCAL_REPOS = [
  {
    path: "/work/private/novo-projeto",
    name: "novo-projeto",
    originUrl: "https://github.com/calionauta/novo-projeto.git",
    lastActivityAt: "2026-12-16T10:00:00.000Z",
    projectId: null,
  },
  {
    path: "/repos/gogogo",
    name: "gogogo",
    originUrl: null,
    lastActivityAt: "2026-12-16T09:00:00.000Z",
    projectId: "proj_gogogo",
  },
];

const THREADS = {
  proj_gogogo: [
    { title: "fix parse_duration", titleFallback: null, updatedAt: 30 },
    { title: null, titleFallback: "Fallback title", updatedAt: 40 },
  ],
  proj_admin: [],
};

function systemOne(choice, confidence, probabilities) {
  return new Response(JSON.stringify({ answers: { project: { type: "choice", choice, confidence, probabilities } } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function setup({
  settings = {},
  projects = PROJECTS,
  readmes = READMES,
  threads = THREADS,
  respond,
  hosts,
  discovered,
  createProject,
  mentions = {},
  mentionError,
} = {}) {
  const calls = [];
  const reads = [];
  const hostReads = [];
  const discoverCalls = [];
  const createdProjects = [];
  const threadCalls = [];
  const mentionCalls = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), init, body });
    if (respond) return respond(String(url), init);
    return systemOne("gogogo", 0.93, { gogogo: 0.93, "server-admin": 0.07, Personal: 0 });
  };
  const dataDir = mkdtempSync(join(tmpdir(), "project-router-test-"));
  const merged = {
    baseUrl: "http://decision.test/typesafe/v1",
    model: "jev-latest",
    apiKey: "secret-key",
    threshold: 0.8,
    debounceMs: 3000,
    throttleMs: 15000,
    includePersonal: true,
    autoPick: false,
    suggestLocalRepos: true,
    projectInstructions: "Prefer the repo the prompt names.",
    ...settings,
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "project-router",
    dataDir,
    sdk: {
      projects: {
        list: async (args) => projects.filter((project) => args?.includePersonal === true || project.kind !== "personal"),
        create: async (args) => {
          createdProjects.push(args);
          if (createProject) return createProject(args);
          return {
            id: "proj_new",
            name: args.name,
            kind: "standard",
            gitRemoteUrl: null,
            sources: [{ path: args.source.path ?? args.source.remoteUrl ?? "", isDefault: true, hostId: args.source.hostId }],
          };
        },
      },
      files: {
        read: async ({ path, hostId }) => {
          if (hostId !== undefined) hostReads.push({ hostId, path });
          else reads.push(path);
          if (!(path in readmes)) throw new Error("HTTP 404: Path does not exist");
          return { content: readmes[path] };
        },
      },
      hosts: {
        list: async () =>
          hosts ?? [
            { id: "host_server", lifecycle: { phase: "active" } },
            { id: "host_mac", lifecycle: { phase: "suspended" } },
          ],
        experimental_discoverRepos: async ({ hostId }) => {
          discoverCalls.push(hostId);
          if (discovered instanceof Error) throw discovered;
          const repos = Array.isArray(discovered) ? discovered : (discovered?.[hostId] ?? []);
          return { repos, truncated: false, unreadableCount: 0 };
        },
      },
      threads: {
        list: async ({ projectId }) => {
          threadCalls.push(projectId);
          return threads[projectId] ?? [];
        },
        resolveMentions: async ({ threadIds }) => {
          mentionCalls.push(threadIds);
          if (mentionError instanceof Error) throw mentionError;
          return threadIds
            .filter((threadId) => threadId in mentions)
            .map((threadId) => ({ threadId, label: mentions[threadId], projectId: "proj_gogogo" }));
        },
      },
    },
  });
  const { apiKey, ...configValues } = merged;
  await bb.storage.kv.set("config:v1", configValues);
  if (apiKey !== "") {
    const dir = bb.storage.experimental_directory();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "decision-api-key"), apiKey, { mode: 0o600 });
  }
  await plugin(bb);
  return {
    calls,
    reads,
    hostReads,
    discoverCalls,
    createdProjects,
    threadCalls,
    mentionCalls,
    harness,
    cleanup: () => {
      globalThis.fetch = previousFetch;
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("route sends the enriched criteria: README prose, recent thread titles, path and git remote", async (t) => {
  const env = await setup();
  t.after(() => env.cleanup());
  const outcome = await env.harness.behavior.callRpc("route", { text: "fix the parse_duration crash" });

  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].url, "http://decision.test/typesafe/v1/systemone");
  assert.equal(env.calls[0].init.headers.authorization, "Bearer secret-key");
  assert.equal(env.calls[0].body.model, "jev-latest");
  assert.equal(env.calls[0].body.state.prompt, "fix the parse_duration crash");

  const question = env.calls[0].body.questions.project;
  assert.equal(question.type, "choice");
  assert.match(question.instructions, /README summary/);
  assert.match(question.instructions, /Prefer the repo the prompt names/);

  const criteria = question.criteria;
  assert.deepEqual(Object.keys(criteria), ["gogogo", "server-admin", "Personal"]);
  assert.match(criteria.gogogo, /About: gogogo An agent-native product foundation in Go\. docs/);
  assert.match(criteria.gogogo, /Recent threads: Fallback title; fix parse_duration\./);
  assert.match(criteria.gogogo, /Files at \/repos\/gogogo\./);
  assert.match(criteria.gogogo, /Git remote https:\/\/github\.com\/calionauta\/gogogo\.git\./);
  assert.doesNotMatch(criteria.gogogo, /secret code sample|Build|\[docs\]/);
  assert.match(criteria.Personal, /does not work in a project/);

  assert.equal(outcome.status, "ok");
  assert.equal(outcome.decision.projectId, "proj_gogogo");
  assert.equal(outcome.decision.projectName, "gogogo");
  assert.equal(outcome.decision.confident, true);
  assert.equal(outcome.decision.threshold, 0.8);
  assert.equal(outcome.decision.model, "jev-latest");
  assert.equal(outcome.decision.probabilities[0].projectId, "proj_gogogo");
});

test("route tolerates a missing README and still answers", async (t) => {
  const env = await setup({ readmes: {} });
  t.after(() => env.cleanup());
  const outcome = await env.harness.behavior.callRpc("route", { text: "anything" });
  assert.equal(outcome.status, "ok");
  const criteria = env.calls[0].body.questions.project.criteria;
  assert.doesNotMatch(criteria.gogogo, /About:/);
  assert.match(criteria.gogogo, /Recent threads:/);
});

test("a pick below the threshold comes back not confident", async (t) => {
  const env = await setup({ respond: () => systemOne("gogogo", 0.41, { gogogo: 0.44, "server-admin": 0.17 }) });
  t.after(() => env.cleanup());
  const outcome = await env.harness.behavior.callRpc("route", { text: "melhorar o jogo de terapia" });
  assert.equal(outcome.status, "ok");
  assert.equal(outcome.decision.confident, false);
  assert.equal(outcome.decision.confidence, 0.41);
  assert.equal(outcome.decision.probabilities[0].probability, 0.44);
});

test("a pick exactly at the threshold is confident", async (t) => {
  const env = await setup({ respond: () => systemOne("gogogo", 0.8, { gogogo: 0.8, "server-admin": 0.1 }) });
  t.after(() => env.cleanup());
  const outcome = await env.harness.behavior.callRpc("route", { text: "anything" });
  assert.equal(outcome.status, "ok");
  assert.equal(outcome.decision.confident, true);
});

test("excluding Personal drops it from the criteria", async (t) => {
  const env = await setup({ settings: { includePersonal: false } });
  t.after(() => env.cleanup());
  await env.harness.behavior.callRpc("route", { text: "anything" });
  assert.deepEqual(Object.keys(env.calls[0].body.questions.project.criteria), ["gogogo", "server-admin"]);
  assert.doesNotMatch(env.calls[0].body.questions.project.instructions, /Personal option/);
});

test("a single option answers without calling the model", async (t) => {
  const env = await setup({ projects: [PROJECTS[0]] });
  t.after(() => env.cleanup());
  const outcome = await env.harness.behavior.callRpc("route", { text: "anything" });
  assert.equal(outcome.status, "ok");
  assert.equal(outcome.decision.projectId, "proj_gogogo");
  assert.equal(outcome.decision.confidence, 1);
  assert.match(outcome.decision.model, /model skipped/);
  assert.equal(env.calls.length, 0);
});

test("an answer naming an unknown option is a response error", async (t) => {
  const env = await setup({ respond: () => systemOne("nowhere", 0.9, {}) });
  t.after(() => env.cleanup());
  const outcome = await env.harness.behavior.callRpc("route", { text: "anything" });
  assert.equal(outcome.status, "error");
  assert.equal(outcome.error.kind, "response");
  assert.match(outcome.error.message, /unknown option "nowhere"/);
});

test("HTTP failures become typed errors: auth, quota, endpoint, server", async (t) => {
  const cases = [
    [401, "auth"],
    [403, "auth"],
    [429, "quota"],
    [402, "quota"],
    [404, "endpoint"],
    [503, "server"],
  ];
  for (const [status, kind] of cases) {
    const env = await setup({ respond: () => new Response("nope", { status }) });
    t.after(() => env.cleanup());
    const outcome = await env.harness.behavior.callRpc("route", { text: "anything" });
    assert.equal(outcome.status, "error", `HTTP ${status}`);
    assert.equal(outcome.error.kind, kind, `HTTP ${status}`);
  }
});

test("a refused connection is a network error and a timeout is a timeout error", async (t) => {
  let env = await setup({
    respond: () => {
      throw new TypeError("fetch failed");
    },
  });
  t.after(() => env.cleanup());
  let outcome = await env.harness.behavior.callRpc("route", { text: "anything" });
  assert.equal(outcome.error.kind, "network");
  assert.match(outcome.error.message, /Could not reach http:\/\/decision\.test\/typesafe\/v1/);

  env = await setup({
    respond: () => {
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      throw error;
    },
  });
  t.after(() => env.cleanup());
  outcome = await env.harness.behavior.callRpc("route", { text: "anything" });
  assert.equal(outcome.error.kind, "timeout");
});

test("a missing API key reports setup without calling the model", async (t) => {
  const env = await setup({ settings: { apiKey: "" } });
  t.after(() => env.cleanup());
  const outcome = await env.harness.behavior.callRpc("route", { text: "anything" });
  assert.equal(outcome.status, "error");
  assert.equal(outcome.error.kind, "setup");
  assert.equal(env.calls.length, 0);
});

test("config reports settings, setup state and health; a failed route flips health to error until a good call", async (t) => {
  let fail = true;
  const env = await setup({
    settings: { throttleMs: 5000 },
    respond: () => (fail ? new Response("bad key", { status: 401 }) : systemOne("gogogo", 0.93)),
  });
  t.after(() => env.cleanup());

  let config = await env.harness.behavior.callRpc("config", {});
  assert.equal(config.autoPick, false);
  assert.equal(config.routeSelectedProject, true);
  assert.equal(config.threshold, 0.8);
  assert.equal(config.throttleMs, 5000);
  assert.equal(config.personalProjectId, "proj_personal");
  assert.equal(config.configured, true);
  assert.equal(config.apiKeySet, true);
  assert.equal(config.health.state, "unknown");
  // Config must be cheap: no README reads or thread lookups just to render setup/health state.
  assert.equal(env.reads.length, 0);
  assert.equal(env.threadCalls.length, 0);

  await env.harness.behavior.callRpc("route", { text: "anything" });
  config = await env.harness.behavior.callRpc("config", {});
  assert.equal(config.health.state, "error");
  assert.equal(config.health.error.kind, "auth");
  assert.equal(typeof config.health.checkedAt, "number");

  fail = false;
  const check = await env.harness.behavior.callRpc("check", {});
  assert.equal(check.ok, true);
  assert.equal(typeof check.latencyMs, "number");
  config = await env.harness.behavior.callRpc("config", {});
  assert.equal(config.health.state, "ok");
  assert.equal(config.health.error, null);
});

test("config reports not configured without an API key and never calls the model", async (t) => {
  const env = await setup({ settings: { apiKey: "", autoPick: true } });
  t.after(() => env.cleanup());
  const config = await env.harness.behavior.callRpc("config", {});
  assert.equal(config.configured, false);
  assert.equal(config.apiKeySet, false);
  assert.equal(config.autoPick, true);
  assert.equal(env.calls.length, 0);
});

test("check probes the model with at most two projects and reports failure", async (t) => {
  const env = await setup({ respond: () => new Response("quota", { status: 429 }) });
  t.after(() => env.cleanup());
  const result = await env.harness.behavior.callRpc("check", {});
  assert.equal(result.ok, false);
  assert.equal(result.error.kind, "quota");
  assert.equal(env.calls.length, 1);
  assert.deepEqual(Object.keys(env.calls[0].body.questions.project.criteria), ["gogogo", "server-admin"]);
  assert.deepEqual(env.calls[0].body.state, { probe: "health check" });
});

test("CLI route prints the pick, threshold verdict and probabilities; --json emits the outcome", async (t) => {
  const env = await setup();
  t.after(() => env.cleanup());
  const text = await env.harness.runCli(["route", "fix the", "duration bug"]);
  assert.equal(text.exitCode, 0);
  assert.match(text.stdout, /Picked: gogogo \(proj_gogogo\)/);
  assert.match(text.stdout, /Confidence: 0\.93 \(threshold 0\.8 → sets the picker\)/);
  assert.match(text.stdout, /0\.93  gogogo \(proj_gogogo\)/);
  assert.equal(env.calls[0].body.state.prompt, "fix the duration bug");

  const json = await env.harness.runCli(["route", "--json", "anything"]);
  assert.equal(json.exitCode, 0);
  assert.equal(JSON.parse(json.stdout).status, "ok");
  assert.equal(JSON.parse(json.stdout).decision.projectId, "proj_gogogo");
});

test("CLI route says NOT set below the threshold and exits 1 on a decision error", async (t) => {
  let env = await setup({ respond: () => systemOne("gogogo", 0.31) });
  t.after(() => env.cleanup());
  const low = await env.harness.runCli(["route", "anything"]);
  assert.equal(low.exitCode, 0);
  assert.match(low.stdout, /NOT set: shown for the user to apply/);

  env = await setup({ respond: () => new Response("bad", { status: 401 }) });
  t.after(() => env.cleanup());
  const failed = await env.harness.runCli(["route", "anything"]);
  assert.equal(failed.exitCode, 1);
  assert.match(failed.stdout, /Error \(auth\)/);
});

test("CLI catalog prints the criteria descriptions the model sees", async (t) => {
  const env = await setup();
  t.after(() => env.cleanup());
  const out = await env.harness.runCli(["catalog"]);
  assert.equal(out.exitCode, 0);
  assert.match(out.stdout, /gogogo \(proj_gogogo\)/);
  assert.match(out.stdout, /About: gogogo An agent-native product foundation in Go/);
  assert.match(out.stdout, /Recent threads: Fallback title; fix parse_duration/);
});

test("CLI catalog lists local repo candidates when suggestLocalRepos is on", async (t) => {
  const env = await setup({
    settings: { suggestLocalRepos: true },
    discovered: LOCAL_REPOS,
    readmes: { ...READMES, "/work/private/novo-projeto/README.md": "A tiny CLI for invoices." },
  });
  t.after(() => env.cleanup());
  const json = await env.harness.runCli(["catalog", "--json"]);
  assert.equal(json.exitCode, 0);
  const options = JSON.parse(json.stdout);
  const local = options.find((option) => option.label === "novo-projeto");
  assert.equal(local.kind, "local_repo");
  assert.equal(local.id, "/work/private/novo-projeto");
  assert.match(local.description, /not a bb project yet/);
  const text = await env.harness.runCli(["catalog"]);
  assert.equal(text.exitCode, 0);
  assert.match(text.stdout, /novo-projeto \(\/work\/private\/novo-projeto, not in bb yet\)/);
});

test("CLI check reports the answer latency", async (t) => {
  const env = await setup();
  t.after(() => env.cleanup());
  const out = await env.harness.runCli(["check"]);
  assert.equal(out.exitCode, 0);
  assert.match(out.stdout, /Decision model answered in \d+ ms/);
});

test("config defaults match Orchestrate's time settings and enable local repo search", async (t) => {
  const env = await setup();
  t.after(() => env.cleanup());
  const config = await env.harness.behavior.callRpc("config_get", null);
  assert.equal(config.defaults.debounceMs, 3000);
  assert.equal(config.defaults.throttleMs, 15000);
  assert.equal(config.defaults.threshold, 0.8);
  assert.equal(config.defaults.routeSelectedProject, true);
  assert.equal(config.defaults.suggestLocalRepos, true);
  assert.equal(config.values.debounceMs, 3000);
});

test("suggestLocalRepos can be turned off and then never scans the host", async (t) => {
  const env = await setup({ settings: { suggestLocalRepos: false }, discovered: LOCAL_REPOS });
  t.after(() => env.cleanup());
  const outcome = await env.harness.behavior.callRpc("route", { text: "work on the invoices CLI", hostId: "host_server" });
  assert.equal(outcome.status, "ok");
  assert.equal(env.discoverCalls.length, 0);
  assert.deepEqual(Object.keys(env.calls[0].body.questions.project.criteria), ["gogogo", "server-admin", "Personal"]);
});

test("local repo suggestions add not-in-bb repos to the criteria without their path", async (t) => {
  const env = await setup({
    settings: { suggestLocalRepos: true },
    discovered: LOCAL_REPOS,
    readmes: {
      ...READMES,
      "/work/private/novo-projeto/README.md": "# Novo Projeto\n\n[![badge](x.svg)](y)\n\nA tiny CLI for invoices and billing.",
    },
    respond: () => systemOne("novo-projeto", 0.92, { "novo-projeto": 0.92, gogogo: 0.05, "server-admin": 0.03 }),
  });
  t.after(() => env.cleanup());
  const outcome = await env.harness.behavior.callRpc("route", { text: "fix the invoice CLI", hostId: "host_server" });
  assert.equal(outcome.status, "ok");
  assert.equal(env.discoverCalls[0], "host_server");
  assert.deepEqual(env.hostReads, [{ hostId: "host_server", path: "/work/private/novo-projeto/README.md" }]);

  const question = env.calls[0].body.questions.project;
  assert.match(question.instructions, /local git repositories are not bb projects yet/);
  assert.deepEqual(Object.keys(question.criteria), ["gogogo", "server-admin", "Personal", "novo-projeto"]);
  assert.match(question.criteria["novo-projeto"], /not a bb project yet/);
  assert.match(question.criteria["novo-projeto"], /About: Novo Projeto A tiny CLI for invoices and billing\./);
  assert.match(question.criteria["novo-projeto"], /Git remote https:\/\/github\.com\/calionauta\/novo-projeto\.git/);
  assert.doesNotMatch(question.criteria["novo-projeto"], /\/work\/private|\/repos\//);
  for (const description of Object.values(question.criteria)) {
    assert.doesNotMatch(description, /\/work\/private/);
  }
  assert.equal(outcome.decision.kind, "local_repo");
  assert.equal(outcome.decision.projectName, "novo-projeto");
  assert.equal(outcome.decision.localRepo.path, "/work/private/novo-projeto");
  assert.equal(outcome.decision.localRepo.hostId, "host_server");
  assert.equal(outcome.decision.confident, true);
  assert.equal(outcome.decision.probabilities[0].kind, "local_repo");
  assert.equal(outcome.decision.probabilities[0].localRepo.name, "novo-projeto");
});

test("local repo discovery is best effort: a failing scan leaves routing working", async (t) => {
  const env = await setup({ settings: { suggestLocalRepos: true }, discovered: new Error("host offline") });
  t.after(() => env.cleanup());
  const outcome = await env.harness.behavior.callRpc("route", { text: "anything", hostId: "host_server" });
  assert.equal(outcome.status, "ok");
  assert.equal(outcome.decision.kind, "project");
  assert.equal(env.discoverCalls.length, 1);
  assert.deepEqual(Object.keys(env.calls[0].body.questions.project.criteria), ["gogogo", "server-admin", "Personal"]);
});

test("host resolution uses the selected project's source host, then an active host", async (t) => {
  let env = await setup({ settings: { suggestLocalRepos: true }, discovered: [] });
  t.after(() => env.cleanup());
  await env.harness.behavior.callRpc("route", { text: "anything", projectId: "proj_gogogo" });
  assert.deepEqual(env.discoverCalls, ["host_gogogo"]);

  env = await setup({ settings: { suggestLocalRepos: true }, discovered: [] });
  t.after(() => env.cleanup());
  await env.harness.behavior.callRpc("route", { text: "anything" });
  assert.deepEqual(env.discoverCalls, ["host_server"]);
});

test("local repo discovery is cached per host and createProject invalidates that cache", async (t) => {
  const env = await setup({
    settings: { suggestLocalRepos: true },
    discovered: LOCAL_REPOS,
    readmes: {
      ...READMES,
      "/work/private/novo-projeto/README.md": "A tiny CLI for invoices and billing.",
    },
  });
  t.after(() => env.cleanup());
  await env.harness.behavior.callRpc("route", { text: "one", hostId: "host_server" });
  await env.harness.behavior.callRpc("route", { text: "two", hostId: "host_server" });
  assert.equal(env.discoverCalls.length, 1);
  assert.equal(env.hostReads.length, 1);

  const created = await env.harness.behavior.callRpc("createProject", {
    hostId: "host_server",
    path: "/work/private/novo-projeto",
    name: "Invoices CLI",
  });
  assert.deepEqual(created, { status: "ok", projectId: "proj_new", projectName: "Invoices CLI" });
  assert.deepEqual(env.createdProjects, [
    { name: "Invoices CLI", source: { type: "local_path", hostId: "host_server", path: "/work/private/novo-projeto" } },
  ]);

  await env.harness.behavior.callRpc("route", { text: "three", hostId: "host_server" });
  assert.equal(env.discoverCalls.length, 2);
});

test("config_save validates debounce and throttle ranges and config_reset restores defaults", async (t) => {
  const env = await setup();
  t.after(() => env.cleanup());
  const before = await env.harness.behavior.callRpc("config_get", null);
  const bad = { ...before.values, debounceMs: 50 };
  await assert.rejects(
    () => env.harness.behavior.callRpc("config_save", { values: bad }),
    /Debounce must be between 150 and 5000 ms/,
  );
  const saved = await env.harness.behavior.callRpc("config_save", {
    values: { ...before.values, debounceMs: 1200, throttleMs: 6000, routeSelectedProject: false },
  });
  assert.equal(saved.values.debounceMs, 1200);
  assert.equal(saved.values.throttleMs, 6000);
  assert.equal(saved.values.routeSelectedProject, false);
  const routedConfig = await env.harness.behavior.callRpc("config", {});
  assert.equal(routedConfig.routeSelectedProject, false);
  const reset = await env.harness.behavior.callRpc("config_reset", {
    keys: ["debounceMs", "throttleMs", "routeSelectedProject"],
  });
  assert.equal(reset.values.debounceMs, 3000);
  assert.equal(reset.values.throttleMs, 15000);
  assert.equal(reset.values.routeSelectedProject, true);
});

test("createProject returns a typed error when the project cannot be created", async (t) => {
  const env = await setup({
    createProject: () => {
      throw new Error("Project already exists at this path");
    },
  });
  t.after(() => env.cleanup());
  const result = await env.harness.behavior.callRpc("createProject", {
    hostId: "host_server",
    path: "/work/private/novo-projeto",
    name: "Invoices CLI",
  });
  assert.equal(result.status, "error");
  assert.match(result.error.message, /already exists/);
});

test("localRepoOptions dedupes labels, omits paths and survives a missing README", () => {
  const options = localRepoOptions(
    [
      { hostId: "h", path: "/secret/one", name: "app", originUrl: "https://github.com/u/one.git", lastActivityAt: "2026-01-01T00:00:00.000Z" },
      { hostId: "h", path: "/secret/two", name: "app", originUrl: null, lastActivityAt: "2026-01-01T00:00:00.000Z" },
    ],
    new Map([["/secret/one", "# App\n\nDoes things."]]),
  );
  assert.deepEqual(options.map((option) => option.label), ["app", "app (2)"]);
  assert.match(options[0].description, /About: App Does things\./);
  assert.doesNotMatch(options[0].description, /\/secret/);
  assert.deepEqual(dedupeOptionLabels([...projectOptions(PROJECTS), ...options]).map((option) => option.label), [
    "gogogo",
    "server-admin",
    "Personal",
    "app",
    "app (2)",
  ]);
});

test("readmeSummary strips markdown, badges, links and code, and truncates on a word", () => {
  assert.equal(
    readmeSummary("# Title\n\n[![x](b.svg)](u)\n\n**Bold** [word](https://e.com) <span>skip</span>\n\n```\ncode\n```"),
    "Title Bold word skip",
  );
  const long = readmeSummary("word ".repeat(80));
  assert.ok(long.length <= 261);
  assert.ok(long.endsWith("…"));
});

test("projectOptions dedupes labels, describes Personal as no-project and survives no profile", () => {
  const options = projectOptions(
    [PROJECTS[0], { ...PROJECTS[0], id: "proj_copy" }, PROJECTS[2]],
    new Map(),
  );
  assert.deepEqual(
    options.map((option) => option.label),
    ["gogogo", "gogogo (2)", "Personal"],
  );
  assert.match(options[0].description, /Files at \/repos\/gogogo/);
  assert.match(options[2].description, /does not work in a project/);
});

test("a single-option route skips the model and leaves health unknown", async (t) => {
  const env = await setup({
    settings: { includePersonal: false },
    projects: PROJECTS.filter((project) => project.kind === "personal" || project.id === "proj_gogogo"),
  });
  t.after(() => env.cleanup());
  const outcome = await env.harness.behavior.callRpc("route", { text: "anything" });
  assert.equal(outcome.status, "ok");
  assert.equal(outcome.decision.projectId, "proj_gogogo");
  assert.equal(outcome.decision.confidence, 1);
  assert.equal(env.calls.length, 0);
  const config = await env.harness.behavior.callRpc("config", {});
  assert.equal(config.health.state, "unknown");
});

test("routeDelayMs waits for the typing pause, then respects the throttle after the last call", () => {
  assert.equal(routeDelayMs({ now: 0, lastStartedAt: 0, throttleMs: 15000, debounceMs: 350 }), 350);
  assert.equal(routeDelayMs({ now: 1000, lastStartedAt: 1000, throttleMs: 15000, debounceMs: 350 }), 15000);
  assert.equal(routeDelayMs({ now: 10000, lastStartedAt: 1000, throttleMs: 15000, debounceMs: 350 }), 6000);
  assert.equal(routeDelayMs({ now: 17000, lastStartedAt: 1000, throttleMs: 15000, debounceMs: 350 }), 350);
});

test("route expands @thread mention tokens to the label the human sees, keeping unknown ones", async (t) => {
  const env = await setup({
    mentions: { thr_abc123: "Exibir status do orchestrate no bb" },
  });
  t.after(() => env.cleanup());
  const outcome = await env.harness.behavior.callRpc("route", {
    text: "avalie a thread @thread:thr_abc123 e @thread:thr_abc123; veja @thread:thr_unknown",
  });
  assert.equal(outcome.status, "ok");
  assert.deepEqual(env.mentionCalls, [["thr_abc123", "thr_unknown"]]);
  assert.equal(
    env.calls[0].body.state.prompt,
    "avalie a thread @Exibir status do orchestrate no bb e @Exibir status do orchestrate no bb; veja @thread:thr_unknown",
  );
});

test("a failed thread mention lookup leaves the prompt unchanged and routing still works", async (t) => {
  const env = await setup({ mentionError: new Error("threads unavailable") });
  t.after(() => env.cleanup());
  const outcome = await env.harness.behavior.callRpc("route", { text: "veja @thread:thr_abc123" });
  assert.equal(outcome.status, "ok");
  assert.equal(env.calls[0].body.state.prompt, "veja @thread:thr_abc123");
});
