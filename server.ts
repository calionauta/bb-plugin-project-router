import { cliCommand, defineCli, defineRpcContract, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { decisionFromAnswer, personalProjectId, projectOptions, systemOneResponseSchema } from "./lib/decision.ts";

const routeResultSchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  confidence: z.number(),
  confident: z.boolean(),
  threshold: z.number(),
  probabilities: z.array(z.object({ projectId: z.string(), name: z.string(), probability: z.number() })),
  model: z.string(),
  latencyMs: z.number(),
});

const configSchema = z.object({
  autoPick: z.boolean(),
  threshold: z.number(),
  personalProjectId: z.string().nullable(),
});

export const rpcContract = defineRpcContract({
  route: {
    input: z.object({ text: z.string().trim().min(1).max(4000) }),
    output: routeResultSchema,
  },
  config: {
    input: z.object({}),
    output: configSchema,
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
};

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    baseUrl: {
      type: "string",
      label: "Decision API base URL",
      description: "Any endpoint that speaks TypeSafe's System One API; the plugin posts to {baseUrl}/systemone.",
      default: "http://100.67.23.55:3000/typesafe/v1",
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

  async function routerConfig(): Promise<RouterConfig> {
    const values = await settings.get();
    const apiKey = typeof values.apiKey === "string" ? values.apiKey.trim() : "";
    if (apiKey === "") {
      throw new Error("Decision API key is not set. Run: bb plugin config project-router set apiKey <key>");
    }
    return {
      baseUrl: String(values.baseUrl ?? "").trim().replace(/\/+$/, ""),
      model: String(values.model ?? "").trim(),
      apiKey,
      threshold: Number(values.threshold ?? 0.8),
      includePersonal: values.includePersonal !== false,
      projectInstructions: String(values.projectInstructions ?? "").trim(),
      autoPick: values.autoPick === true,
    };
  }

  async function routeText(text: string) {
    const config = await routerConfig();
    const projects = await bb.sdk.projects.list({ includePersonal: config.includePersonal });
    if (projects.length === 0) throw new Error("No projects to choose from.");
    const options = projectOptions(projects);
    if (options.length === 1) {
      return {
        projectId: options[0].project.id,
        projectName: options[0].label,
        confidence: 1,
        confident: true,
        threshold: config.threshold,
        probabilities: [{ projectId: options[0].project.id, name: options[0].label, probability: 1 }],
        model: `${config.model} (only one option, model skipped)`,
        latencyMs: 0,
      };
    }

    const instructions = [
      "Pick the project this prompt wants to work in.",
      "Judge by the project names, where their files live and their git remotes.",
      config.includePersonal ? "Pick the Personal option only when no project fits the prompt." : "",
      config.projectInstructions,
    ]
      .filter(Boolean)
      .join(" ");

    const started = performance.now();
    const response = await fetch(`${config.baseUrl}/systemone`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify({
        model: config.model,
        state: { prompt: text.slice(0, 4000) },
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
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`decision model returned HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
    }
    const parsed = systemOneResponseSchema.parse(await response.json());
    return decisionFromAnswer(parsed.answers.project, options, config.threshold, config.model, Math.round(performance.now() - started));
  }

  bb.rpc.register(rpcContract, {
    route: async ({ text }) => {
      try {
        return await routeText(text);
      } catch (cause) {
        throw new Error(cause instanceof Error ? cause.message : String(cause));
      }
    },
    config: async () => {
      // Does not require the API key: the composer needs autoPick before any call can be made.
      const values = await settings.get();
      const projects = await bb.sdk.projects.list({ includePersonal: true });
      return {
        autoPick: values.autoPick === true,
        threshold: Number(values.threshold ?? 0.8),
        personalProjectId: personalProjectId(projects),
      };
    },
  });

  bb.cli.register(
    defineCli({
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
            if (text === "") throw new PluginCliError("Pass a prompt to route, e.g. bb project-router route \"fix the bug\"");
            const result = await routeText(text);
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(result, null, 2) + "\n" };
            }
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
      },
    }),
  );
}
