import { cliCommand, defineCli, defineRpcContract, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { CONFIG_DEFAULTS, CONFIG_KEYS, configWithDefaults, type ConfigKey, type ProjectRouterConfig } from "./lib/config.ts";
import {
  decisionFromAnswer,
  dedupeOptionLabels,
  expandThreadMentions,
  localRepoOptions,
  personalProjectId,
  projectOptions,
  systemOneResponseSchema,
  threadMentionIds,
  type LocalRepo,
  type LocalRepoOption,
  type ProjectOption,
  type ProjectProfile,
  type RoutingOption,
} from "./lib/decision.ts";


const localRepoSchema = z.object({
  hostId: z.string(),
  path: z.string(),
  name: z.string(),
  originUrl: z.string().nullable(),
  lastActivityAt: z.string(),
  summary: z.string().nullable().optional(),
});

const decisionSchema = z.object({
  kind: z.enum(["project", "local_repo"]),
  projectId: z.string(),
  projectName: z.string(),
  localRepo: localRepoSchema.nullable(),
  confidence: z.number(),
  confident: z.boolean(),
  threshold: z.number(),
  probabilities: z.array(
    z.object({
      projectId: z.string(),
      name: z.string(),
      probability: z.number(),
      kind: z.enum(["project", "local_repo"]),
      localRepo: localRepoSchema.nullable(),
    }),
  ),
  model: z.string(),
  latencyMs: z.number(),
});

const errorKindSchema = z.enum(["setup", "auth", "quota", "timeout", "network", "endpoint", "server", "response", "unknown"]);
type ErrorKind = z.infer<typeof errorKindSchema>;

const routeErrorSchema = z.object({ kind: errorKindSchema, message: z.string() });
type RouteError = z.infer<typeof routeErrorSchema>;

const routeOutcomeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), decision: decisionSchema }),
  z.object({ status: z.literal("error"), error: routeErrorSchema }),
]);

const healthSchema = z.object({
  state: z.enum(["unknown", "ok", "error"]),
  checkedAt: z.number().nullable(),
  error: routeErrorSchema.nullable(),
});

const configSchema = z.object({
  autoPick: z.boolean(),
  routeSelectedProject: z.boolean(),
  suggestLocalRepos: z.boolean(),
  threshold: z.number(),
  debounceMs: z.number(),
  throttleMs: z.number(),
  personalProjectId: z.string().nullable(),
  configured: z.boolean(),
  apiKeySet: z.boolean(),
  health: healthSchema,
  baseUrl: z.string(),
  model: z.string(),
});

const configValuesSchema = z.object({
  baseUrl: z.string(),
  model: z.string(),
  threshold: z.number(),
  debounceMs: z.number(),
  throttleMs: z.number(),
  autoPick: z.boolean(),
  routeSelectedProject: z.boolean(),
  includePersonal: z.boolean(),
  suggestLocalRepos: z.boolean(),
  projectInstructions: z.string(),
});

const checkSchema = z.object({ ok: z.boolean(), latencyMs: z.number().nullable(), error: routeErrorSchema.nullable() });

const createProjectOutcomeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), projectId: z.string(), projectName: z.string() }),
  z.object({ status: z.literal("error"), error: routeErrorSchema }),
]);

export const rpcContract = defineRpcContract({
  route: {
    input: z.object({
      text: z.string().trim().min(1).max(4000),
      hostId: z.string().optional(),
      projectId: z.string().optional(),
    }),
    output: routeOutcomeSchema,
  },
  createProject: {
    input: z.object({
      hostId: z.string().min(1),
      path: z.string().min(1),
      name: z.string().trim().min(1).max(80),
    }),
    output: createProjectOutcomeSchema,
  },
  config: {
    input: z.object({}),
    output: configSchema,
  },
  check: {
    input: z.object({}),
    output: checkSchema,
  },
  config_get: {
    input: z.null(),
    output: z.object({
      values: configValuesSchema,
      defaults: configValuesSchema,
      apiKeySet: z.boolean(),
    }),
  },
  config_save: {
    input: z.object({
      values: configValuesSchema,
      apiKey: z.string().max(4000).nullable().optional(),
    }),
    output: z.object({ values: configValuesSchema, apiKeySet: z.boolean() }),
  },
  config_reset: {
    input: z.object({
      keys: z.array(z.string()).optional(),
      all: z.boolean().optional(),
      clearApiKey: z.boolean().optional(),
    }),
    output: z.object({ values: configValuesSchema, apiKeySet: z.boolean() }),
  },
});

type RouterConfig = {
  baseUrl: string;
  model: string;
  apiKey: string;
  threshold: number;
  debounceMs: number;
  includePersonal: boolean;
  throttleMs: number;
  projectInstructions: string;
  autoPick: boolean;
  routeSelectedProject: boolean;
  suggestLocalRepos: boolean;
};

class DecisionFailure extends Error {
  readonly kind: ErrorKind;
  constructor(kind: ErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

/** What the model is shown about each project, rebuilt at most every 10 minutes. */
const CATALOG_TTL_MS = 10 * 60_000;

export default async function plugin(bb: BbPluginApi) {
  const CONFIG_KV_KEY = "config:v1";
  const SECRET_DIR = bb.storage.experimental_directory();
  const SECRET_FILE = join(SECRET_DIR, "decision-api-key");
  let configCache: ProjectRouterConfig = configWithDefaults(null);
  let decisionApiKeyCache = "";

  async function readStoredSecret(): Promise<string> {
    try {
      return (await readFile(SECRET_FILE, "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }

  async function writeStoredSecret(value: string): Promise<void> {
    if (value === "") {
      await rm(SECRET_FILE, { force: true });
      return;
    }
    await mkdir(SECRET_DIR, { recursive: true });
    await writeFile(SECRET_FILE, value, { mode: 0o600 });
    await chmod(SECRET_FILE, 0o600);
  }

  async function reloadConfig(): Promise<ProjectRouterConfig> {
    const stored = await bb.storage.kv.get<Partial<ProjectRouterConfig>>(CONFIG_KV_KEY);
    configCache = configWithDefaults(stored);
    decisionApiKeyCache = await readStoredSecret();
    return configCache;
  }

  function configViewValues(config: ProjectRouterConfig = configCache): ProjectRouterConfig {
    return { ...config };
  }

  async function readLegacyConfig(): Promise<Partial<ProjectRouterConfig>> {
    const migrated: Partial<ProjectRouterConfig> = {};
    const dataDir = resolve(SECRET_DIR, "../../..");
    try {
      const { DatabaseSync } = (await import("node:sqlite")) as typeof import("node:sqlite");
      const db = new DatabaseSync(join(dataDir, "bb.db"), { readOnly: true });
      try {
        const rows = db
          .prepare("SELECT key, value FROM plugin_settings WHERE plugin_id = ?")
          .all(bb.pluginId) as Array<{ key: string; value: string }>;
        for (const row of rows) {
          if (!(CONFIG_KEYS as readonly string[]).includes(row.key)) continue;
          if (row.key === "suggestLocalRepos") continue;
          try {
            const parsed = JSON.parse(row.value);
            if (parsed !== null && parsed !== undefined) (migrated as Record<string, unknown>)[row.key] = parsed;
          } catch {
            // Ignore a malformed legacy row; the default covers it.
          }
        }
      } finally {
        db.close();
      }
    } catch {
      // Fresh install or an older host without node:sqlite — nothing to migrate.
    }
    for (const name of ["apiKey", "decisionApiKey"]) {
      try {
        const legacyKey = (await readFile(join(dataDir, "plugins", bb.pluginId, "secrets", name), "utf8")).trim();
        if (legacyKey !== "") await writeStoredSecret(legacyKey);
      } catch {
        // No legacy secret under this name.
      }
    }
    return migrated;
  }

  async function initConfig(): Promise<void> {
    const stored = await bb.storage.kv.get<Partial<ProjectRouterConfig>>(CONFIG_KV_KEY);
    if (stored === undefined) {
      await bb.storage.kv.set(CONFIG_KV_KEY, await readLegacyConfig());
    }
    await reloadConfig();
  }

  await initConfig();

  function validateConfigValues(values: ProjectRouterConfig): string | null {
    try {
      const url = new URL(values.baseUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "Decision base URL must use http or https.";
    } catch {
      return "Decision base URL must be a valid URL.";
    }
    if (values.model.trim() === "") return "Decision model must not be empty.";
    if (!(values.threshold >= 0 && values.threshold <= 1)) return "Confidence threshold must be between 0 and 1.";
    if (!(values.debounceMs >= 150 && values.debounceMs <= 5000)) return "Debounce must be between 150 and 5000 ms.";
    if (!(values.throttleMs >= 3000 && values.throttleMs <= 120000)) return "Routing throttle must be between 3000 and 120000 ms.";
    if (JSON.stringify(values).length > 240000) return "Configuration is too large (max 240 KB).";
    return null;
  }

  async function saveConfig(values: ProjectRouterConfig, apiKey?: string | null) {
    const normalized = configWithDefaults(values);
    const problem = validateConfigValues(normalized);
    if (problem !== null) throw new Error(problem);
    await bb.storage.kv.set(CONFIG_KV_KEY, normalized);
    configCache = normalized;
    if (apiKey !== undefined) {
      decisionApiKeyCache = apiKey === null ? "" : apiKey.trim();
      await writeStoredSecret(decisionApiKeyCache);
    }
    return { values: configViewValues(), apiKeySet: decisionApiKeyCache !== "" };
  }

  async function resetConfig(args: { keys?: string[]; all?: boolean; clearApiKey?: boolean }) {
    const next: ProjectRouterConfig = { ...configCache };
    const keys = args.all === true ? CONFIG_KEYS : ((args.keys ?? []) as ConfigKey[]);
    for (const key of keys) {
      if (Object.hasOwn(CONFIG_DEFAULTS, key)) {
        (next as unknown as Record<string, unknown>)[key] = CONFIG_DEFAULTS[key];
      }
    }
    return saveConfig(next, args.clearApiKey === true ? null : undefined);
  }

  let catalog: { at: number; signature: string; options: ProjectOption[] } | null = null;
  let catalogBuilding: Promise<ProjectOption[]> | null = null;
  let health: { at: number; error: RouteError | null } | null = null;
  const localReposCache = new Map<string, { at: number; options: LocalRepoOption[] }>();

  function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, number));
  }

  function rawSettings(config: ProjectRouterConfig = configCache, apiKey: string = decisionApiKeyCache): RouterConfig {
    return {
      baseUrl: String(config.baseUrl ?? "").trim().replace(/\/+$/, ""),
      model: String(config.model ?? "").trim(),
      apiKey: apiKey.trim(),
      threshold: clampNumber(config.threshold, 0, 1, CONFIG_DEFAULTS.threshold),
      debounceMs: Math.round(clampNumber(config.debounceMs, 150, 5000, CONFIG_DEFAULTS.debounceMs)),
      throttleMs: Math.round(clampNumber(config.throttleMs, 3000, 120000, CONFIG_DEFAULTS.throttleMs)),
      includePersonal: config.includePersonal !== false,
      projectInstructions: String(config.projectInstructions ?? "").trim(),
      autoPick: config.autoPick === true,
      routeSelectedProject: config.routeSelectedProject !== false,
      suggestLocalRepos: config.suggestLocalRepos === true,
    };
  }

  async function routerConfig(): Promise<RouterConfig> {
    const config = rawSettings();
    if (config.apiKey === "") {
      throw new DecisionFailure("setup", "The decision API key is not set.");
    }
    if (config.baseUrl === "" || config.model === "") {
      throw new DecisionFailure("setup", "The decision endpoint and model must be set.");
    }
    return config;
  }

  /** Projects with what the model should know about them: README prose and recent thread titles. */
  async function catalogOptions(): Promise<ProjectOption[]> {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const signature = projects
      .map((project) => `${project.id}:${project.name}:${project.sources.map((source) => source.path).join(",")}`)
      .join("|");
    if (catalog !== null && catalog.signature === signature && Date.now() - catalog.at < CATALOG_TTL_MS) {
      return catalog.options;
    }
    if (catalogBuilding !== null) return catalogBuilding;
    catalogBuilding = (async () => {
      const profiles = new Map<string, ProjectProfile>();
      await Promise.all(
        projects.map(async (project) => {
          if (project.kind === "personal") return;
          const path = project.sources.find((source) => source.isDefault)?.path ?? project.sources[0]?.path;
          const [readme, threads] = await Promise.all([
            path === undefined
              ? Promise.resolve(null)
              : bb.sdk.files
                  .read({ path: `${path}/README.md` })
                  .then((file) => (typeof file.content === "string" ? file.content : null))
                  .catch(() => null),
            bb.sdk.threads
              .list({ projectId: project.id, limit: 8 })
              .then((rows) =>
                rows
                  .slice()
                  .sort((a, b) => b.updatedAt - a.updatedAt)
                  .slice(0, 5)
                  .map((row) => row.title ?? row.titleFallback ?? "")
                  .filter((title) => title.trim() !== ""),
              )
              .catch(() => []),
          ]);
          profiles.set(project.id, { readme, threads });
        }),
      );
      const options = projectOptions(projects, profiles);
      catalog = { at: Date.now(), signature, options };
      return options;
    })();
    try {
      return await catalogBuilding;
    } finally {
      catalogBuilding = null;
    }
  }

  /** Recent repos on one machine that are not bb projects; README read once per cache window. */
  async function localRepoOptionsForHost(hostId: string): Promise<LocalRepoOption[]> {
    const cached = localReposCache.get(hostId);
    if (cached !== undefined && Date.now() - cached.at < CATALOG_TTL_MS) return cached.options;
    const found = await bb.sdk.hosts.experimental_discoverRepos({ hostId });
    const repos: LocalRepo[] = found.repos
      .filter((repo) => repo.projectId === null)
      .map((repo) => ({
        hostId,
        path: repo.path,
        name: repo.name,
        originUrl: repo.originUrl,
        lastActivityAt: repo.lastActivityAt,
      }));
    const readmes = new Map<string, string | null>();
    await Promise.all(
      repos.map(async (repo) => {
        const content = await bb.sdk.files
          .read({ hostId, path: `${repo.path}/README.md` })
          .then((file) => (typeof file.content === "string" ? file.content : null))
          .catch(() => null);
        readmes.set(repo.path, content);
      }),
    );
    const options = localRepoOptions(repos, readmes);
    localReposCache.set(hostId, { at: Date.now(), options });
    return options;
  }

  /** Host the composer's new thread targets, falling back to the selected project's host or an active host. */
  async function resolveHostId(hostId: string | undefined, projectId: string | undefined): Promise<string | null> {
    if (hostId !== undefined && hostId !== "") return hostId;
    const projects = await bb.sdk.projects.list({ includePersonal: true }).catch(() => []);
    const project = projectId === undefined ? undefined : projects.find((entry) => entry.id === projectId);
    const source = project?.sources.find((entry) => entry.isDefault) ?? project?.sources[0];
    if (source !== undefined && typeof source.hostId === "string" && source.hostId !== "") return source.hostId;
    const hosts = await bb.sdk.hosts.list().catch(() => []);
    const active = hosts.find((host) => host.lifecycle?.phase === "active") ?? hosts[0];
    return active?.id ?? null;
  }

  function recordHealth(error: RouteError | null) {
    health = { at: Date.now(), error };
  }

  function failureOf(cause: unknown, baseUrl: string): DecisionFailure {
    if (cause instanceof DecisionFailure) return cause;
    if (cause instanceof z.ZodError) {
      return new DecisionFailure("response", "The decision endpoint's answer was not in System One format.");
    }
    if (cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError")) {
      return new DecisionFailure("timeout", "The decision model did not answer within 8 seconds.");
    }
    if (cause instanceof TypeError) {
      return new DecisionFailure("network", `Could not reach ${baseUrl || "the decision endpoint"}: ${cause.message}`);
    }
    const message = cause instanceof Error ? cause.message : String(cause);
    if (/unknown option/i.test(message)) return new DecisionFailure("response", message);
    return new DecisionFailure("unknown", message);
  }

  async function callDecision(config: RouterConfig, options: readonly RoutingOption[], state: Record<string, string>, instructions: string) {
    const started = performance.now();
    let response: Response;
    try {
      response = await fetch(`${config.baseUrl}/systemone`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify({
          model: config.model,
          state,
          questions: {
            project: {
              type: "choice",
              instructions,
              criteria: Object.fromEntries(options.map((option) => [option.label, option.description])),
            },
          },
        }),
        signal: AbortSignal.timeout(8000),
      });
    } catch (cause) {
      throw failureOf(cause, config.baseUrl);
    }
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const detail = body ? `: ${body.slice(0, 160)}` : "";
      if (response.status === 401 || response.status === 403) {
        throw new DecisionFailure("auth", `The decision endpoint rejected the API key (HTTP ${response.status}).`);
      }
      if (
        response.status === 402 ||
        response.status === 429 ||
        /insufficient (credits|quota)|quota (left|exceeded)|credit balance/i.test(body)
      ) {
        throw new DecisionFailure(
          "quota",
          `The decision endpoint has no quota/credits left or is rate limited (HTTP ${response.status})${detail ? " — top up the account or switch keys." : "."}`,
        );
      }
      throw new DecisionFailure(response.status >= 500 ? "server" : "endpoint", `The decision endpoint returned HTTP ${response.status}${detail}`);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new DecisionFailure("response", "The decision endpoint did not return JSON.");
    }
    return { payload, latencyMs: Math.round(performance.now() - started) };
  }

  function instructionsFor(config: RouterConfig, hasLocalRepos: boolean): string {
    return [
      "Pick the project this prompt wants to work in.",
      "Judge by each project's description, its README summary, its recent thread titles, where its files live and its git remote.",
      config.includePersonal ? "Pick the Personal option only when no project fits the prompt." : "",
      hasLocalRepos
        ? "Options described as local git repositories are not bb projects yet; pick one only when it matches the prompt better than every project option."
        : "",
      config.projectInstructions,
    ]
      .filter(Boolean)
      .join(" ");
  }

  async function repoOptionsForHost(config: RouterConfig, hostId: string | null): Promise<LocalRepoOption[]> {
    if (hostId === null || !config.suggestLocalRepos) return [];
    try {
      return await localRepoOptionsForHost(hostId);
    } catch {
      // Local discovery is best effort: an offline host or failed scan leaves the project choices intact.
      return [];
    }
  }

  // The composer sends thread mentions as `@thread:<id>`. Resolve each to the
  // title the human sees so the model keeps the strongest signal in the prompt.
  // Best effort: an unresolved mention keeps its raw token.
  async function expandMentions(text: string): Promise<string> {
    const threadIds = threadMentionIds(text);
    if (threadIds.length === 0) return text;
    try {
      const resolved = await bb.sdk.threads.resolveMentions({ threadIds });
      return expandThreadMentions(
        text,
        new Map(resolved.map((mention) => [mention.threadId, mention.label])),
      );
    } catch (error) {
      bb.log.warn(
        `thread mention resolve failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return text;
    }
  }

  async function routeText(
    text: string,
    context: { hostId?: string; projectId?: string } = {},
  ): Promise<z.infer<typeof routeOutcomeSchema>> {
    let config: RouterConfig;
    try {
      config = await routerConfig();
    } catch (cause) {
      return { status: "error", error: failureOf(cause, "") as RouteError };
    }
    try {
      const all = await catalogOptions();
      const projects = config.includePersonal ? all : all.filter((option) => option.project.kind !== "personal");
      let options: RoutingOption[] = projects;
      if (config.suggestLocalRepos) {
        try {
          const hostId = await resolveHostId(context.hostId, context.projectId);
          const repoOptions = await repoOptionsForHost(config, hostId);
          if (repoOptions.length > 0) options = dedupeOptionLabels([...projects, ...repoOptions]);
        } catch {
          // Local discovery is best effort: an offline host or failed scan leaves the project choices intact.
        }
      }
      const hasLocalRepos = options.some((option) => option.kind === "local_repo");
      if (options.length === 0) throw new DecisionFailure("setup", "No projects to choose from.");
      if (options.length === 1 && options[0].kind === "project") {
        const only = options[0];
        const decision = {
          kind: "project" as const,
          projectId: only.project.id,
          projectName: only.project.name,
          localRepo: null,
          confidence: 1,
          confident: true,
          threshold: config.threshold,
          probabilities: [{ projectId: only.project.id, name: only.label, probability: 1, kind: "project" as const, localRepo: null }],
          model: `${config.model} (only one option, model skipped)`,
          latencyMs: 0,
        };
        // The model was skipped, so it proves nothing about the endpoint: leave health as it was.
        return { status: "ok", decision };
      }
      const prompt = await expandMentions(text);
      const { payload, latencyMs } = await callDecision(
        config,
        options,
        { prompt: prompt.slice(0, 4000) },
        instructionsFor(config, hasLocalRepos),
      );
      const parsed = systemOneResponseSchema.parse(payload);
      const decision = decisionFromAnswer(parsed.answers.project, options, config.threshold, config.model, latencyMs);
      recordHealth(null);
      return { status: "ok", decision };
    } catch (cause) {
      const failure = failureOf(cause, config.baseUrl);
      const error: RouteError = { kind: failure.kind, message: failure.message };
      recordHealth(error);
      return { status: "error", error };
    }
  }

  function healthView(): z.infer<typeof healthSchema> {
    if (health === null) return { state: "unknown", checkedAt: null, error: null };
    return { state: health.error === null ? "ok" : "error", checkedAt: health.at, error: health.error };
  }

  async function configView(): Promise<z.infer<typeof configSchema>> {
    // Never requires the API key: the composer and settings must show setup state before any call can be made.
    const config = rawSettings();
    // Only the project list, not the README/thread catalog: config is fetched on every composer mount and focus.
    const projects = await bb.sdk.projects.list({ includePersonal: true }).catch(() => []);
    return {
      autoPick: config.autoPick,
      routeSelectedProject: config.routeSelectedProject,
      threshold: config.threshold,
      debounceMs: config.debounceMs,
      throttleMs: config.throttleMs,
      personalProjectId: personalProjectId(projects),
      configured: config.apiKey !== "" && config.baseUrl !== "" && config.model !== "",
      apiKeySet: config.apiKey !== "",
      health: healthView(),
      baseUrl: config.baseUrl,
      model: config.model,
      suggestLocalRepos: config.suggestLocalRepos,
    };
  }

  async function createProjectFromRepo(input: { hostId: string; path: string; name: string }) {
    try {
      const project = await bb.sdk.projects.create({
        name: input.name.trim(),
        source: { type: "local_path", hostId: input.hostId, path: input.path },
      });
      localReposCache.delete(input.hostId);
      return { status: "ok" as const, projectId: project.id, projectName: project.name };
    } catch (cause) {
      const failure = failureOf(cause, "");
      return { status: "error" as const, error: { kind: failure.kind, message: failure.message } };
    }
  }

  async function checkModel(): Promise<z.infer<typeof checkSchema>> {
    try {
      const config = await routerConfig();
      const options = await catalogOptions();
      const usable = options.filter((option) => option.project.kind !== "personal");
      if (usable.length === 0) throw new DecisionFailure("setup", "No projects to choose from.");
      const probe = usable.slice(0, 2);
      const { payload, latencyMs } = await callDecision(
        config,
        probe,
        { probe: "health check" },
        "Choose any option; this is a connection check.",
      );
      const parsed = systemOneResponseSchema.parse(payload);
      decisionFromAnswer(parsed.answers.project, probe, config.threshold, config.model, latencyMs);
      recordHealth(null);
      return { ok: true, latencyMs, error: null };
    } catch (cause) {
      const config = rawSettings();
      const failure = failureOf(cause, config.baseUrl);
      const error: RouteError = { kind: failure.kind, message: failure.message };
      recordHealth(error);
      return { ok: false, latencyMs: null, error };
    }
  }

  bb.rpc.register(rpcContract, {
    route: async ({ text, hostId, projectId }) => routeText(text, { hostId, projectId }),
    createProject: async (input) => createProjectFromRepo(input),
    config: async () => configView(),
    check: async () => checkModel(),
    config_get: async () => ({
      values: configViewValues(),
      defaults: { ...CONFIG_DEFAULTS },
      apiKeySet: decisionApiKeyCache !== "",
    }),
    config_save: async ({ values, apiKey }) => saveConfig(values, apiKey),
    config_reset: async (args) => resetConfig(args),
  });

  const cli = defineCli({
    name: "project-router",
    summary: "Pick the BB project a new thread's prompt belongs to with a System One decision model",
    commands: {
      route: cliCommand({
        summary: "Dry-run the project choice for a prompt and print the confidence",
        positionals: [
          {
            name: "prompt",
            description: "The prompt text (quote it if it has spaces)",
            required: true,
            variadic: true,
          },
        ],
        options: {
          json: { type: "boolean", description: "Print the decision as JSON" },
        },
        run: async (input) => {
          const parts = input.positionals.prompt;
          const text = (Array.isArray(parts) ? parts.join(" ") : String(parts ?? "")).trim();
          if (text === "") throw new PluginCliError('Pass a prompt to route, e.g. bb project-router route "fix the bug"');
          const outcome = await routeText(text);
          if (input.options.json) {
            return { exitCode: outcome.status === "ok" ? 0 : 1, stdout: JSON.stringify(outcome, null, 2) + "\n" };
          }
          if (outcome.status === "error") {
            return { exitCode: 1, stdout: `Error (${outcome.error.kind}): ${outcome.error.message}\n` };
          }
          const result = outcome.decision;
          const abs = Math.round(result.confidence * 1000) / 1000;
          const lines = [
            `Picked: ${result.projectName} (${result.projectId})`,
            `Confidence: ${abs} (threshold ${result.threshold} → ${result.confident ? "sets the picker" : "NOT set: shown for the user to apply"})`,
            "Probabilities:",
            ...result.probabilities.map((entry) => `  ${entry.probability.toFixed(2)}  ${entry.name} (${entry.projectId})`),
            `Model: ${result.model} · ${result.latencyMs} ms`,
          ];
          return { exitCode: 0, stdout: lines.join("\n") + "\n" };
        },
      }),
      catalog: cliCommand({
        summary: "Print the project options and descriptions the decision model sees",
        options: {
          json: { type: "boolean", description: "Print the options as JSON" },
        },
        run: async (input) => {
          let options: RoutingOption[] = await catalogOptions();
          const config = rawSettings();
          if (config.suggestLocalRepos) {
            try {
              const hostId = await resolveHostId(undefined, undefined);
              const repoOptions = await repoOptionsForHost(config, hostId);
              if (repoOptions.length > 0) options = dedupeOptionLabels([...options, ...repoOptions]);
            } catch {
              // Catalog still lists projects when local discovery fails.
            }
          }
          if (input.options.json) {
            return {
              exitCode: 0,
              stdout:
                JSON.stringify(
                  options.map((option) => ({
                    label: option.label,
                    id: option.kind === "project" ? option.project.id : option.repo.path,
                    kind: option.kind,
                    description: option.description,
                  })),
                  null,
                  2,
                ) + "\n",
            };
          }
          const lines = options.flatMap((option) => [
            option.kind === "project"
              ? `${option.label} (${option.project.id})`
              : `${option.label} (${option.repo.path}, not in bb yet)`,
            `  ${option.description}`,
            "",
          ]);
          return { exitCode: 0, stdout: lines.join("\n").trimEnd() + "\n" };
        },
      }),
      check: cliCommand({
        summary: "Test the configured decision endpoint, model and API key",
        run: async () => {
          const result = await checkModel();
          if (result.ok) {
            return { exitCode: 0, stdout: `Decision model answered in ${result.latencyMs} ms.\n` };
          }
          return { exitCode: 1, stdout: `Error (${result.error?.kind}): ${result.error?.message}\n` };
        },
      }),
    },
  });

  bb.cli.register(cli);
}
