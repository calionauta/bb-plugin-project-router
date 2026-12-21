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

/** Signals about what a project is, read once and cached by the server. */
export interface ProjectProfile {
  /** README.md text, or null when the project has none. */
  readme?: string | null;
  /** Most recent thread titles, newest first. */
  threads?: readonly string[];
}

export interface ProjectOption {
  kind: "project";
  label: string;
  project: ProjectInfo;
  description: string;
}

/** A git repository on a machine that is not a bb project yet. */
export interface LocalRepo {
  hostId: string;
  path: string;
  name: string;
  originUrl: string | null;
  lastActivityAt: string;
}

export interface LocalRepoOption {
  kind: "local_repo";
  label: string;
  repo: LocalRepo;
  description: string;
}

export type RoutingOption = ProjectOption | LocalRepoOption;

/** The Personal project's id ("Don't work in a project"), when it is listed. */
export function personalProjectId(projects: readonly ProjectInfo[]): string | null {
  return projects.find((project) => project.kind === "personal")?.id ?? null;
}

/** First readable prose of a README: no badges, images, HTML, links-as-urls or heading marks. */
export function readmeSummary(text: string, max = 260): string {
  const clean = text
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^[\s>]*#{1,6}\s*/gm, "")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,.;:\s]+$/, "")}…`;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function projectDescription(project: ProjectInfo, profile: ProjectProfile | undefined, path: string | undefined): string {
  if (project.kind === "personal") {
    return "No project fits the prompt; start a thread that does not work in a project.";
  }
  const parts: string[] = [`Project ${project.name}.`];
  const about = profile?.readme ? readmeSummary(profile.readme) : "";
  if (about !== "") parts.push(`About: ${clip(about, 240)}`);
  const threads = (profile?.threads ?? []).filter((title) => title.trim() !== "").slice(0, 5);
  if (threads.length > 0) parts.push(`Recent threads: ${threads.map((title) => clip(title, 60)).join("; ")}.`);
  if (path !== undefined) parts.push(`Files at ${path}.`);
  if (project.gitRemoteUrl !== null) parts.push(`Git remote ${project.gitRemoteUrl}.`);
  return clip(parts.join(" "), 700);
}

/** One choice option per project; duplicate names get a numeric suffix so labels stay unique. */
export function projectOptions(
  projects: readonly ProjectInfo[],
  profiles: ReadonlyMap<string, ProjectProfile> = new Map(),
): ProjectOption[] {
  const seen = new Map<string, number>();
  return projects.map((project) => {
    const base = project.name.trim() || project.id;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const label = count === 1 ? base : `${base} (${count})`;
    const path = project.sources.find((source) => source.isDefault)?.path ?? project.sources[0]?.path;
    return { kind: "project" as const, label, project, description: projectDescription(project, profiles.get(project.id), path) };
  });
}

/** Local git repositories the model may pick; the absolute path is never shown to the model. */
export function localRepoOptions(
  repos: readonly LocalRepo[],
  readmes: ReadonlyMap<string, string | null> = new Map(),
): LocalRepoOption[] {
  const seen = new Map<string, number>();
  return repos.map((repo) => {
    const base = repo.name.trim() || "repository";
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const label = count === 1 ? base : `${base} (${count})`;
    const prose = readmes.get(repo.path);
    const parts: string[] = [`Local git repository ${repo.name}, not a bb project yet.`];
    if (prose) parts.push(`About: ${clip(readmeSummary(prose), 240)}`);
    if (repo.originUrl !== null) parts.push(`Git remote ${repo.originUrl}.`);
    return { kind: "local_repo" as const, label, repo, description: clip(parts.join(" "), 700) };
  });
}

/** Make labels unique across a mix of project and local-repo options, keeping first-come labels intact. */
export function dedupeOptionLabels<T extends RoutingOption>(options: readonly T[]): T[] {
  const used = new Set<string>();
  return options.map((option) => {
    let label = option.label;
    if (used.has(label)) {
      let n = 2;
      while (used.has(`${option.label} (${n})`)) n += 1;
      label = `${option.label} (${n})`;
    }
    used.add(label);
    return label === option.label ? option : { ...option, label };
  });
}

export function isGitHubRemote(originUrl: string | null | undefined): boolean {
  return originUrl != null && /(^|[@/.-])github\.com[:/]/i.test(originUrl);
}

/** Thread ids in `@thread:<id>` mention tokens, unique in order of appearance. */
export function threadMentionIds(text: string): string[] {
  return [...new Set([...text.matchAll(/@thread:([A-Za-z0-9_-]+)/g)].map((match) => match[1]!))];
}

/**
 * Replace `@thread:<id>` tokens whose label resolved with `@<label>`; unknown
 * tokens stay as they came. The model never sees thread ids, only this text.
 */
export function expandThreadMentions(text: string, labels: ReadonlyMap<string, string>): string {
  return text.replace(/@thread:([A-Za-z0-9_-]+)/g, (token, id: string) => {
    const label = labels.get(id)?.trim();
    return label ? `@${label}` : token;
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
  kind: "project" | "local_repo";
  projectId: string;
  projectName: string;
  /** Present when kind is "local_repo": selecting it creates a project first. */
  localRepo: LocalRepo | null;
  confidence: number;
  confident: boolean;
  threshold: number;
  probabilities: {
    projectId: string;
    name: string;
    probability: number;
    kind: "project" | "local_repo";
    localRepo: LocalRepo | null;
  }[];
  model: string;
  latencyMs: number;
}

export function decisionFromAnswer(
  answer: z.infer<typeof systemOneResponseSchema>["answers"]["project"],
  options: readonly RoutingOption[],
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
      projectId: option.kind === "project" ? option.project.id : option.repo.path,
      name: option.label,
      probability: answer.probabilities?.[option.label] ?? 0,
      kind: option.kind,
      localRepo: option.kind === "local_repo" ? option.repo : null,
    }))
    .sort((a, b) => b.probability - a.probability);
  const pickedId = picked.kind === "project" ? picked.project.id : picked.repo.path;
  const pickedName = picked.kind === "project" ? picked.project.name : picked.repo.name;
  return {
    kind: picked.kind,
    projectId: pickedId,
    projectName: pickedName,
    localRepo: picked.kind === "local_repo" ? picked.repo : null,
    confidence: answer.confidence,
    confident: answer.confidence >= threshold,
    threshold,
    probabilities,
    model,
    latencyMs,
  };
}
