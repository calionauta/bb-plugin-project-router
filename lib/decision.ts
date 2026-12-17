// Pure parts of the routing decision: how projects become choice options and
// how a TypeSafe System One choice answer becomes a pick.
import { z } from "zod";

export interface ProjectInfo {
  id: string;
  name: string;
  kind: string;
  gitRemoteUrl: string | null;
  sources: readonly { path: string; isDefault: boolean }[];
}

export interface ProjectOption {
  label: string;
  project: ProjectInfo;
  description: string;
}

/** The Personal project's id ("Don't work in a project"), when it is listed. */
export function personalProjectId(projects: readonly ProjectInfo[]): string | null {
  return projects.find((project) => project.kind === "personal")?.id ?? null;
}

/** One choice option per project; duplicate names get a numeric suffix so labels stay unique. */
export function projectOptions(projects: readonly ProjectInfo[]): ProjectOption[] {
  const seen = new Map<string, number>();
  return projects.map((project) => {
    const base = project.name.trim() || project.id;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const label = count === 1 ? base : `${base} (${count})`;
    const path = project.sources.find((source) => source.isDefault)?.path ?? project.sources[0]?.path;
    const description = project.kind === "personal"
      ? "No project fits the prompt; start a thread that does not work in a project."
      : [
          `Project ${project.name}.`,
          path === undefined ? "" : `Files at ${path}.`,
          project.gitRemoteUrl === null ? "" : `Git remote ${project.gitRemoteUrl}.`,
        ]
          .filter(Boolean)
          .join(" ");
    return { label, project, description };
  });
}

/** The System One response for our one choice question, by label. */
export const systemOneResponseSchema = z.object({
  answers: z.object({
    project: z.object({
      type: z.literal("choice"),
      choice: z.string(),
      confidence: z.number(),
      probabilities: z.record(z.string(), z.number()).optional(),
    }),
  }),
});

export interface Decision {
  projectId: string;
  projectName: string;
  confidence: number;
  confident: boolean;
  threshold: number;
  probabilities: { projectId: string; name: string; probability: number }[];
  model: string;
  latencyMs: number;
}

export function decisionFromAnswer(
  answer: z.infer<typeof systemOneResponseSchema>["answers"]["project"],
  options: readonly ProjectOption[],
  threshold: number,
  model: string,
  latencyMs: number,
): Decision {
  const picked = options.find((option) => option.label === answer.choice);
  if (picked === undefined) {
    throw new Error(`Decision model picked unknown option "${answer.choice}"`);
  }
  const probabilities = options
    .map((option) => ({
      projectId: option.project.id,
      name: option.label,
      probability: answer.probabilities?.[option.label] ?? 0,
    }))
    .sort((a, b) => b.probability - a.probability);
  return {
    projectId: picked.project.id,
    projectName: picked.project.name,
    confidence: answer.confidence,
    confident: answer.confidence >= threshold,
    threshold,
    probabilities,
    model,
    latencyMs,
  };
}
