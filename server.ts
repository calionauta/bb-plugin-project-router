import { cliCommand, defineCli, defineRpcContract, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  decisionFromAnswer,
  personalProjectId,
  projectOptions,
  systemOneResponseSchema,
  type ProjectOption,
  type ProjectProfile,
} from "./lib/decision.ts";

const decisionSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  confidence: z.number(),
  confident: z.boolean(),
  threshold: z.number(),
  probabilities: z.array(z.object({ projectId: z.string(), name: z.string(), probability: z.number() })),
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
  holdSend: z.boolean(),
  threshold: z.number(),
  personalProjectId: z.string().nullable(),
  configured: z.boolean(),
  apiKeySet: z.boolean(),
  health: healthSchema,
  baseUrl: z.string(),
  model: z.string(),
});

const checkSchema = z.object({ ok: z.boolean(), latencyMs: z.number().nullable(), error: routeErrorSchema.nullable() });

export const rpcContract = defineRpcContract({
  route: {
    input: z.object({ text: z.string().trim().min(1).max(4000) }),
    output: routeOutcomeSchema,
  },
  config: {
    input: z.object({}),
    output: configSchema,
  },
  check: {
    input: z.object({}),
    output: checkSchema,
  },
});

type RouterConfig = {
  baseUrl: string;
  model: string;
  apiKey: string;
  threshold: number;
  includePersonal: boolean;
  projectInstructions: string;
  autoPick: boolean;
  holdSend: boolean;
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
  const settings = bb.settings.define({
    baseUrl: {
      type: "string",
      label: "Decision API base URL",
      description:
        "Any endpoint that speaks TypeSafe's System One API (e.g. https://api.typesafe.ai/v1 or your own gateway); the plugin posts to {baseUrl}/systemone.",
      default: "https://api.typesafe.ai/v1",
      experimental_schema: z.string().refine(
        (value) => {
          try {
            const url = new URL(value);
            return url.protocol === "http:" || url.protocol === "https:";
          } catch {
            return false;
          }
        },
        { message: "Must be an http or https URL" },
      ),
    },
    model: {
      type: "string",
      label: "Decision model",
      description: "Model id sent to the System One endpoint, e.g. jev-latest.",
      default: "jev-latest",
    },
    apiKey: {
      type: "string",
      label: "Decision API key",
      description: "Bearer token for the decision endpoint. Stored as a secret.",
      secret: true,
    },
    threshold: {
      type: "number",
      label: "Confidence to pick automatically",
      description: "A decision with confidence >= this value sets the project picker; below it the pick is shown for you to apply.",
      default: 0.8,
      experimental_schema: z.number().min(0).max(1),
    },
    autoPick: {
      type: "boolean",
      label: "Run automatically in New thread composers",
      description:
        "The composer's Project Router toggle starts on. Confident picks fill the project picker when the composer starts without a project; a project you chose yourself is never overwritten, you get a Use button instead.",
      default: false,
    },
    holdSend: {
      type: "boolean",
      label: "Hold sending until the project is picked",
      description:
        "While a new-thread prompt is being matched to a project, Enter and the send button wait (about a second) so the thread starts in the picked project.",
      default: true,
    },
    includePersonal: {
      type: "boolean",
      label: "Offer “Don't work in a project” as an option",
      description: "Lets the decision model pick the Personal project when no project fits the prompt.",
      default: true,
    },
    projectInstructions: {
      type: "string",
      label: "Extra routing instructions",
      description: "Appended to the model's instructions, in plain English.",
      default: "",
      experimental_multiline: true,
    },
  });

  let catalog: { at: number; signature: string; options: ProjectOption[] } | null = null;
  let catalogBuilding: Promise<ProjectOption[]> | null = null;
  let health: { at: number; error: RouteError | null } | null = null;

  function rawSettings(values: Record<string, string | number | boolean | undefined>) {
    const baseUrl = String(values.baseUrl ?? "").trim().replace(/\/+$/, "");
    const model = String(values.model ?? "").trim();
    const apiKey = typeof values.apiKey === "string" ? values.apiKey.trim() : "";
    return {
      baseUrl,
      model,
      apiKey,
      threshold: Number(values.threshold ?? 0.8),
      includePersonal: values.includePersonal !== false,
      projectInstructions: String(values.projectInstructions ?? "").trim(),
      autoPick: values.autoPick === true,
      holdSend: values.holdSend !== false,
    };
  }

  async function routerConfig(): Promise<RouterConfig> {
    const config = rawSettings(await settings.get());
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

  async function callDecision(config: RouterConfig, options: readonly ProjectOption[], state: Record<string, string>, instructions: string) {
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
      if (response.status === 402 || response.status === 429) {
        throw new DecisionFailure("quota", `The decision endpoint has no quota left or is rate limited (HTTP ${response.status}).`);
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

  function instructionsFor(config: RouterConfig): string {
    return [
      "Pick the project this prompt wants to work in.",
      "Judge by each project's description, its README summary, its recent thread titles, where its files live and its git remote.",
      config.includePersonal ? "Pick the Personal option only when no project fits the prompt." : "",
      config.projectInstructions,
    ]
      .filter(Boolean)
      .join(" ");
  }

  async function routeText(text: string): Promise<z.infer<typeof routeOutcomeSchema>> {
    let config: RouterConfig;
    try {
      config = await routerConfig();
    } catch (cause) {
      return { status: "error", error: failureOf(cause, "") as RouteError };
    }
    try {
      const all = await catalogOptions();
      const options = config.includePersonal ? all : all.filter((option) => option.project.kind !== "personal");
      if (options.length === 0) throw new DecisionFailure("setup", "No projects to choose from.");
      if (options.length === 1) {
        const only = options[0];
        const decision = {
          projectId: only.project.id,
          projectName: only.project.name,
          confidence: 1,
          confident: true,
          threshold: config.threshold,
          probabilities: [{ projectId: only.project.id, name: only.label, probability: 1 }],
          model: `${config.model} (only one option, model skipped)`,
          latencyMs: 0,
        };
        // The model was skipped, so it proves nothing about the endpoint: leave health as it was.
        return { status: "ok", decision };
      }
      const { payload, latencyMs } = await callDecision(
        config,
        options,
        { prompt: text.slice(0, 4000) },
        instructionsFor(config),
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
    const config = rawSettings(await settings.get());
    // Only the project list, not the README/thread catalog: config is fetched on every composer mount and focus.
    const projects = await bb.sdk.projects.list({ includePersonal: true }).catch(() => []);
    return {
      autoPick: config.autoPick,
      holdSend: config.holdSend,
      threshold: config.threshold,
      personalProjectId: personalProjectId(projects),
      configured: config.apiKey !== "" && config.baseUrl !== "" && config.model !== "",
      apiKeySet: config.apiKey !== "",
      health: healthView(),
      baseUrl: config.baseUrl,
      model: config.model,
    };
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
      const config = rawSettings(await settings.get());
      const failure = failureOf(cause, config.baseUrl);
      const error: RouteError = { kind: failure.kind, message: failure.message };
      recordHealth(error);
      return { ok: false, latencyMs: null, error };
    }
  }

  bb.rpc.register(rpcContract, {
    route: async ({ text }) => routeText(text),
    config: async () => configView(),
    check: async () => checkModel(),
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
          const options = await catalogOptions();
          if (input.options.json) {
            return {
              exitCode: 0,
              stdout:
                JSON.stringify(
                  options.map((option) => ({ label: option.label, id: option.project.id, description: option.description })),
                  null,
                  2,
                ) + "\n",
            };
          }
          const lines = options.flatMap((option) => [`${option.label} (${option.project.id})`, `  ${option.description}`, ""]);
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
