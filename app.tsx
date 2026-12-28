import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { definePluginApp, useBbNavigate, useComposer, useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { ProjectRouterConfig } from "@/components/project-router-config";
import { ActivityMotion } from "@/components/ui/activity-motion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { PhaseRing } from "@/components/ui/phase-ring";
import { TooltipContent, TooltipProvider, TooltipRoot, TooltipTrigger } from "@/components/ui/tooltip";
import { routeErrorCopy as errorCopy, type RouteError } from "@/lib/error-copy";
import { cn, routeDelayMs } from "@/lib/utils";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

type LocalRepo = {
  hostId: string;
  path: string;
  name: string;
  originUrl: string | null;
  lastActivityAt: string;
};
type DecisionKind = "project" | "local_repo";
type Decision = {
  kind: DecisionKind;
  projectId: string;
  projectName: string;
  localRepo: LocalRepo | null;
  confidence: number;
  confident: boolean;
  threshold: number;
  probabilities: {
    projectId: string;
    name: string;
    probability: number;
    kind: DecisionKind;
    localRepo: LocalRepo | null;
  }[];
  model: string;
  latencyMs: number;
};
type ConfirmRepo = {
  repo: LocalRepo;
  name: string;
  busy: boolean;
  error: string | null;
};
type Outcome = { status: "ok"; decision: Decision } | { status: "error"; error: RouteError };
type PluginConfig = {
  autoPick: boolean;
  routeSelectedProject: boolean;
  suggestLocalRepos: boolean;
  threshold: number;
  debounceMs: number;
  throttleMs: number;
  personalProjectId: string | null;
  configured: boolean;
  apiKeySet: boolean;
  health: { state: "unknown" | "ok" | "error"; checkedAt: number | null; error: RouteError | null };
  baseUrl: string;
  model: string;
};

type Entry = {
  enabled: boolean;
  userToggled: boolean;
  phase: "waiting" | "requesting" | null;
  phaseStartedAt: number;
  phaseDurationMs: number;
  lastRouteAt: number;
  pendingText: string | null;
  settledText: string | null;
  outcome: Outcome | null;
  applied: boolean;
  automatic: boolean;
  // Project id owned by the router's automatic pick; null for a manual or preset selection.
  autoProjectId: string | null;
  // Real project the composer started with (BB remembers the last used one).
  presetProjectId: string | null;
  dismissed: boolean;
  seq: number;
  confirmRepo: ConfirmRepo | null;
};

const EMPTY: Entry = {
  enabled: false,
  userToggled: false,
  phase: null,
  phaseStartedAt: 0,
  phaseDurationMs: 0,
  lastRouteAt: 0,
  pendingText: null,
  settledText: null,
  outcome: null,
  applied: false,
  automatic: false,
  autoProjectId: null,
  presetProjectId: null,
  dismissed: false,
  seq: 0,
  confirmRepo: null,
};

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let loadedConfig: PluginConfig | null = null;
let configRequest: Promise<void> | null = null;

function emit() {
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function useLiveEntry(key: string): Entry {
  return useSyncExternalStore(subscribe, () => entries.get(key) ?? EMPTY, () => EMPTY);
}

function useConfig(): PluginConfig | null {
  return useSyncExternalStore(subscribe, () => loadedConfig, () => null);
}

function entryOf(key: string): Entry {
  return entries.get(key) ?? EMPTY;
}

function patch(key: string, next: Partial<Entry>) {
  entries.set(key, { ...entryOf(key), ...next });
  emit();
}

function refreshConfig(rpc: Rpc) {
  if (configRequest !== null) return;
  configRequest = rpc
    .call("config", {})
    .then(
      (next) => {
        loadedConfig = next as PluginConfig;
        for (const [key, entry] of entries) {
          if (!entry.userToggled) entries.set(key, { ...entry, enabled: next.autoPick });
        }
        emit();
      },
      () => {},
    )
    .finally(() => {
      configRequest = null;
    });
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function ageLabel(at: number | null): string {
  if (at === null) return "never";
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(at).toLocaleDateString();
}

function isGitHubUrl(url: string | null | undefined): boolean {
  return url != null && /(^|[@/.-])github\.com[:/]/i.test(url);
}

function composerProjectId(composer: ReturnType<typeof useComposer>): string | null {
  return composer.selection?.projectId ?? (composer.scope.kind === "new-thread" ? composer.scope.projectId : null);
}

function composerHostId(composer: ReturnType<typeof useComposer>): string | null {
  const env = composer.selection?.environment;
  if (env === undefined) return null;
  if (env.type === "host" && typeof env.hostId === "string" && env.hostId !== "") return env.hostId;
  if (env.type === "provider" && env.machine?.type === "existing" && env.machine.hostId !== "") return env.machine.hostId;
  return null;
}

async function selectProject(
  composer: ReturnType<typeof useComposer>,
  projectId: string,
  waitMs = 0,
  isCancelled: () => boolean = () => false,
): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (isCancelled()) return false;
    try {
      const settled = await composer.setSelection({ projectId });
      if (settled.projectId === projectId) return !isCancelled();
    } catch {
      // The composer can remount while a new project appears; retry below when asked.
    }
    if (isCancelled() || Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Row shell shared by every banner state: leading glyph, copy, trailing actions. */
function BannerCard({
  icon,
  tone = "neutral",
  title,
  subtitle,
  children,
}: {
  icon: React.ReactNode;
  tone?: "neutral" | "success" | "warning" | "error";
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div
      aria-live="polite"
      className={cn(
        "mb-2 rounded-xl border bg-card px-3 py-2.5 text-sm shadow-sm",
        tone === "error" ? "border-destructive/40" : "border-border/80",
      )}
    >
      <div className="flex items-center gap-3">
        <div
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-full",
            tone === "success" && "bg-primary/10 text-primary",
            tone === "warning" && "bg-muted text-muted-foreground",
            tone === "error" && "bg-destructive/10 text-destructive",
            tone === "neutral" && "bg-muted text-muted-foreground",
          )}
        >
          {icon}
        </div>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 leading-5">
          <span className="font-medium text-foreground">{title}</span>
          {subtitle === undefined ? null : <span className="text-xs text-muted-foreground">{subtitle}</span>}
        </div>
      </div>
      {children === undefined || children === null ? null : <div className="mt-2 pl-10">{children}</div>}
    </div>
  );
}

const ROUTE_DEBOUNCE_MS = 3000;

function RouterToggle() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const key = composer.key;
  const entry = useLiveEntry(key);
  const config = useConfig();
  useEffect(() => {
    refreshConfig(rpc);
  }, [rpc]);
  const configured = config?.configured === true;
  const healthError = config?.health.state === "error" ? config.health.error : null;
  const usable = configured && healthError === null;
  const enabled = usable && entry.enabled;
  const selectedProjectId =
    composer.selection?.projectId ??
    (composer.scope.kind === "new-thread" ? composer.scope.projectId : null);
  const selectedRealProjectId =
    selectedProjectId !== null && selectedProjectId !== (config?.personalProjectId ?? null)
      ? selectedProjectId
      : null;
  const problem = healthError === null ? null : errorCopy(healthError);
  const debounceMs = config?.debounceMs ?? ROUTE_DEBOUNCE_MS;
  const pauseMs = entry.phaseDurationMs > 0 ? entry.phaseDurationMs : debounceMs;
  const seconds = Math.round(pauseMs / 100) / 10;
  const throttled = pauseMs > debounceMs;
  const state =
    config === null
      ? "Loading"
      : !configured
        ? "Not set up"
        : healthError !== null
          ? "Unavailable"
          : enabled
            ? "On"
            : "Off";
  const summary =
    config === null
      ? "Reading settings…"
      : !configured
        ? "Add a decision model in Settings → Project Router to route new threads automatically."
        : healthError !== null
          ? "Routing is paused until the decision model works again."
          : !enabled
            ? "Off for this composer. Click to turn on."
            : "Evaluates your prompt and picks the project that fits. Click to pause.";
  const title = `Project Router — ${state.toLowerCase()}`;
  const description = summary;
  let status: string | null = null;
  if (enabled && entry.phase !== null) {
    status =
      entry.phase === "waiting"
        ? throttled
          ? `Cooldown — next check in ${seconds} s.`
          : `Waiting for a typing pause — checking in ${seconds} s.`
        : "Checking which project fits the prompt…";
  } else if (
    enabled &&
    composer.scope.kind === "new-thread" &&
    selectedRealProjectId !== null &&
    selectedRealProjectId !== entry.autoProjectId &&
    !(config?.routeSelectedProject === true && selectedRealProjectId === entry.presetProjectId) &&
    !entry.applied
  ) {
    status = entry.dismissed
      ? "You picked this project — routing stays out of it."
      : "Project already selected — routing skipped.";
  }
  const label = status === null ? `${title}. ${description}` : `${title}. ${description} Now: ${status}`;
  return (
    <TooltipProvider delayDuration={200}>
      <TooltipRoot>
        <TooltipTrigger asChild>
          <span className="inline-flex" tabIndex={-1}>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={label}
              aria-pressed={enabled}
              aria-busy={enabled && entry.phase !== null}
              disabled={!usable}
              className={cn(
                "relative size-8 text-muted-foreground transition-colors",
                enabled && "text-foreground",
                !usable &&
                  "border border-dashed border-border bg-muted/40 text-muted-foreground/70 disabled:pointer-events-auto disabled:cursor-not-allowed disabled:opacity-100",
              )}
              onClick={() => {
                const next = !entryOf(key).enabled;
                patch(
                  key,
                  next
                    ? { enabled: true, userToggled: true }
                    : {
                        enabled: false,
                        userToggled: true,
                        phase: null,
                        phaseStartedAt: 0,
                        phaseDurationMs: 0,
                        pendingText: null,
                        settledText: null,
                        outcome: null,
                        applied: false,
                        automatic: false,
                        dismissed: false,
                        confirmRepo: null,
                      },
                );
              }}
            >
              {enabled && entry.phase !== null ? (
                <PhaseRing
                  kind={entry.phase}
                  startedAt={entry.phaseStartedAt}
                  durationMs={entry.phaseDurationMs}
                  className="text-primary"
                />
              ) : null}
              <Icon name="FolderSearch" className="size-4" />
              {!usable && healthError !== null ? (
                <span
                  aria-hidden
                  className="absolute right-1.5 top-1.5 size-1.5 rounded-full bg-destructive"
                />
              ) : null}
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent
          side="top"
          sideOffset={8}
          className="w-[22rem] max-w-[calc(100vw-2rem)] p-4 whitespace-normal break-words"
        >
          <div className="space-y-3 text-xs leading-relaxed">
            <section className="space-y-1.5">
              <div className="flex items-center gap-2.5">
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-full ring-2 ring-background"
                  style={{ background: enabled ? "#10b981" : healthError !== null ? "#ef4444" : "#a1a1aa" }}
                />
                <span className="text-[13px] font-semibold tracking-[-0.01em] text-foreground">
                  Project Router
                </span>
                <span className="ml-auto shrink-0 whitespace-nowrap rounded-full border border-border/70 bg-muted/50 px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                  {state}
                </span>
              </div>
              <p className="pl-4 text-muted-foreground">{summary}</p>
            </section>
            {healthError === null || problem === null ? null : (
              <div className="rounded-lg border border-destructive/25 bg-destructive/5 px-3 py-2">
                <p className="font-medium text-destructive">{problem.title}</p>
                <p className="mt-0.5 text-muted-foreground">{problem.hint}</p>
              </div>
            )}
            {status === null ? null : (
              <div className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-muted-foreground">
                <span className="mr-1 font-medium text-foreground">Now</span>
                {status}
              </div>
            )}
          </div>
        </TooltipContent>
      </TooltipRoot>
    </TooltipProvider>
  );
}

function RepoBadges({ repo }: { repo: LocalRepo }) {
  return (
    <>
      {isGitHubUrl(repo.originUrl) ? (
        <Badge variant="secondary" className="gap-1 px-1.5 py-0 text-[10px] font-medium">
          <Icon name="GithubLogo" className="size-3 fill-current [&_*]:stroke-0" />
          GitHub
        </Badge>
      ) : (
        <Badge variant="secondary" className="gap-1 px-1.5 py-0 text-[10px] font-medium">
          <Icon name="GitBranch" className="size-3" />
          Local repo
        </Badge>
      )}
      <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal">
        Not in bb yet
      </Badge>
    </>
  );
}

function DecisionCard({
  decision,
  applied,
  automatic,
  canClear,
  onUse,
  onChooseRepo,
  onClear,
  onChange,
}: {
  decision: Decision;
  applied: boolean;
  automatic: boolean;
  canClear: boolean;
  onUse: (decision: Decision, projectId: string, projectName: string) => void;
  onChooseRepo: (repo: LocalRepo) => void;
  onClear: () => void;
  onChange: () => void;
}) {
  const detail = `${percent(decision.confidence)} confidence · ${decision.latencyMs} ms`;
  if (decision.kind === "local_repo" && decision.localRepo !== null) {
    if (decision.confident) {
      const repo = decision.localRepo;
      return (
        <BannerCard
          tone="neutral"
          icon={<Icon name="GitBranch" className="size-4" />}
          title={`Looks like ${decision.projectName}`}
          subtitle={`${detail} · not a bb project yet`}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <RepoBadges repo={repo} />
            <Button type="button" size="sm" className="h-7 px-2.5 text-xs" onClick={() => onChooseRepo(repo)}>
              Add {repo.name} as a project…
            </Button>
          </div>
        </BannerCard>
      );
    }
  }
  if (decision.kind === "project" && applied) {
    const selectedDetail = automatic
      ? `Selected automatically · ${percent(decision.confidence)} confidence ≥ ${percent(decision.threshold)} threshold · ${decision.latencyMs} ms`
      : decision.confidence >= decision.threshold
        ? `Selected · ${percent(decision.confidence)} confidence ≥ ${percent(decision.threshold)} threshold · ${decision.latencyMs} ms`
        : `Selected · ${percent(decision.confidence)} confidence below ${percent(decision.threshold)} threshold · ${decision.latencyMs} ms`;
    return (
      <BannerCard
        tone="success"
        icon={<Icon name="CircleCheck" className="size-4" />}
        title={`Project set to ${decision.projectName}`}
        subtitle={selectedDetail}
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={onChange}>
            Change project…
          </Button>
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2.5 text-xs" disabled={!canClear} onClick={onClear}>
            Clear project
          </Button>
        </div>
      </BannerCard>
    );
  }
  if (decision.kind === "project" && decision.confident) {
    return (
      <BannerCard
        tone="neutral"
        icon={<Icon name="FolderSearch" className="size-4" />}
        title={`Looks like ${decision.projectName}`}
        subtitle={`${detail} · picker unchanged`}
      >
        <Button type="button" size="sm" className="h-7 px-2.5 text-xs" onClick={() => onUse(decision, decision.projectId, decision.projectName)}>
          Use {decision.projectName}
        </Button>
      </BannerCard>
    );
  }
  const ranked = decision.probabilities.filter((entry) => entry.probability > 0);
  const projects = ranked.filter((entry) => entry.kind === "project").slice(0, 2);
  const repos = ranked.filter((entry) => entry.kind === "local_repo" && entry.localRepo !== null).slice(0, 2);
  return (
    <BannerCard
      tone="warning"
      icon={<Icon name="CircleQuestion" className="size-4" />}
      title="Not sure which project"
      subtitle={`${percent(decision.confidence)} is below your ${percent(decision.threshold)} threshold`}
    >
      <div className="space-y-1.5">
        {projects.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {projects.map((option, index) => (
              <Button
                key={option.projectId}
                type="button"
                size="sm"
                variant={index === 0 ? "outline" : "ghost"}
                className="h-7 max-w-[260px] gap-1.5 px-2.5 text-xs"
                onClick={() => onUse(decision, option.projectId, option.name)}
              >
                <span className="truncate">Use {option.name}</span>
                <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-medium">
                  {percent(option.probability)}
                </Badge>
              </Button>
            ))}
          </div>
        ) : null}
        {repos.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {repos.map((option) =>
              option.localRepo === null ? null : (
                <Button
                  key={option.localRepo.path}
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 max-w-[360px] gap-1.5 px-2.5 text-xs"
                  onClick={() => onChooseRepo(option.localRepo as LocalRepo)}
                >
                  <span className="truncate">{option.name}</span>
                  <RepoBadges repo={option.localRepo} />
                  <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-medium">
                    {percent(option.probability)}
                  </Badge>
                </Button>
              ),
            )}
          </div>
        ) : null}
      </div>
    </BannerCard>
  );
}

function ConfirmRepoCard({
  pending,
  onName,
  onCancel,
  onConfirm,
}: {
  pending: ConfirmRepo;
  onName: (name: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <BannerCard
      tone="neutral"
      icon={<Icon name="GitBranch" className="size-4" />}
      title={`Add ${pending.repo.name} as a project?`}
      subtitle="Not in bb yet — creates a project for this folder"
    >
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {isGitHubUrl(pending.repo.originUrl) ? (
            <Badge variant="secondary" className="gap-1 px-1.5 py-0 text-[10px] font-medium">
              <Icon name="GithubLogo" className="size-3 fill-current [&_*]:stroke-0" />
              GitHub
            </Badge>
          ) : null}
          <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground" title={pending.repo.path}>
            {pending.repo.path}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <input
            aria-label="Project name"
            value={pending.name}
            disabled={pending.busy}
            onChange={(event) => onName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                onConfirm();
              }
            }}
            className="h-7 w-48 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          />
          <Button
            type="button"
            size="sm"
            className="h-7 px-2.5 text-xs"
            disabled={pending.busy || pending.name.trim() === ""}
            onClick={onConfirm}
          >
            {pending.busy ? "Creating…" : "Create project & use"}
          </Button>
          <Button type="button" size="sm" variant="ghost" className="h-7 px-2.5 text-xs" disabled={pending.busy} onClick={onCancel}>
            Cancel
          </Button>
        </div>
        {pending.error === null ? null : <p className="text-xs text-destructive">{pending.error}</p>}
      </div>
    </BannerCard>
  );
}

function RouterBanner() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const rootRef = useRef<HTMLDivElement | null>(null);

  const key = composer.key;
  const entry = useLiveEntry(key);
  const config = useConfig();
  const debounceMs = config?.debounceMs ?? ROUTE_DEBOUNCE_MS;
  const scope = composer.scope;
  const isNewThread = scope.kind === "new-thread";
  const selectedProjectId =
    composer.selection?.projectId ??
    (scope.kind === "new-thread" ? scope.projectId : null);
  // BB's personal project means "Don't work in a project", so it counts as no project selected.
  const selectedRealProjectId =
    selectedProjectId !== null && selectedProjectId !== (config?.personalProjectId ?? null)
      ? selectedProjectId
      : null;
  const text = composer.text.trim();
  const configured = config?.configured === true;

  // Read config once on mount and again whenever the window regains focus (settings may have changed).
  useEffect(() => {
    if (!isNewThread) return;
    const load = () => refreshConfig(rpc);
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [isNewThread, rpc]);

  // Initialize per-composer state once; the toggle defaults to the configured autoPick.
  useEffect(() => {
    if (!isNewThread) return;
    if (entries.has(key)) return;
    entries.set(key, {
      ...EMPTY,
      enabled: loadedConfig?.autoPick ?? false,
      presetProjectId: selectedProjectId,
    });
    emit();
  }, [isNewThread, key]);

  // A manual pick or clear in the composer picker ends the router's claim on it.
  useEffect(() => {
    if (!isNewThread || config === null) return;
    const current = entryOf(key);
    if (current.pendingText !== null) return;
    const outcome = current.outcome;
    const appliedDecision =
      current.applied && outcome !== null && outcome.status === "ok" && outcome.decision.kind === "project"
        ? outcome.decision.projectId
        : null;
    const routerOwned = selectedRealProjectId !== null && selectedRealProjectId === current.autoProjectId;
    const selectedPreset =
      selectedRealProjectId !== null &&
      selectedRealProjectId === current.presetProjectId &&
      (current.autoProjectId === null || current.autoProjectId === current.presetProjectId);
    if (selectedRealProjectId === null) {
      if (current.presetProjectId === null && current.autoProjectId === null && !current.applied && !current.automatic) {
        return;
      }
      patch(key, {
        presetProjectId: null,
        autoProjectId: null,
        ...(current.applied || current.automatic
          ? { applied: false, automatic: false, dismissed: outcome !== null }
          : {}),
      });
      return;
    }
    if (routerOwned || selectedPreset) return;
    if (current.applied && appliedDecision === selectedRealProjectId) return;
    if (
      current.presetProjectId === null &&
      current.autoProjectId === null &&
      !current.applied &&
      !current.automatic &&
      (outcome === null || current.dismissed)
    ) {
      // BB can apply the last-used project after this entry was created: adopt it as the preset.
      // A picker change by the user marks the entry dismissed, so it stays locked instead.
      if (!current.dismissed) patch(key, { presetProjectId: selectedRealProjectId });
      return;
    }
    patch(key, {
      presetProjectId: null,
      autoProjectId: null,
      applied: false,
      automatic: false,
      dismissed: true,
    });
  }, [
    isNewThread,
    key,
    config?.personalProjectId,
    config?.routeSelectedProject,
    composer.selection?.projectId,
    entry.autoProjectId,
    entry.pendingText,
    entry.presetProjectId,
    selectedRealProjectId,
  ]);

  const route = useCallback(
    (value: string) => {
      const current = entryOf(key);
      const seq = current.seq + 1;
      const replacingAutoProjectId = current.autoProjectId;
      const requestProjectId = composerProjectId(composer);
      const fallbackProjectId =
        (loadedConfig?.routeSelectedProject !== false ? current.presetProjectId : null) ??
        loadedConfig?.personalProjectId ??
        null;
      const revertAutoPick = async (): Promise<string | null> => {
        if (replacingAutoProjectId === null || fallbackProjectId === null) return null;
        if ((composer.selection?.projectId ?? null) !== replacingAutoProjectId) return null;
        const cancelled = () => {
          const latest = entryOf(key);
          return latest.seq !== seq || !latest.enabled || latest.pendingText !== value;
        };
        const reverted = await selectProject(composer, fallbackProjectId, 2000, cancelled);
        return reverted ? fallbackProjectId : null;
      };
      const autoCleared = (revertedTo: string | null) =>
        revertedTo !== null && (composer.selection?.projectId ?? null) === revertedTo;
      patch(key, {
        seq,
        phase: "requesting",
        phaseStartedAt: Date.now(),
        phaseDurationMs: 0,
        lastRouteAt: Date.now(),
        pendingText: value,
        settledText: null,
        outcome: null,
        applied: false,
        automatic: false,
        dismissed: false,
        confirmRepo: null,
      });
      const hostId = composerHostId(composer);
      // The RPC caps prompt text at 4000 characters; keep the full draft text as the settled key.
      void rpc.call("route", {
        text: value.slice(0, 4000),
        ...(hostId !== null ? { hostId } : {}),
        ...(requestProjectId !== null ? { projectId: requestProjectId } : {}),
      }).then(
        async (outcome) => {
          const atAnswer = entryOf(key);
          if (atAnswer.seq !== seq || atAnswer.pendingText !== value) return;
          const selectionNow = composerProjectId(composer);
          if (selectionNow !== requestProjectId) {
            patch(key, {
              pendingText: null,
              phase: null,
              settledText: null,
              outcome: null,
              applied: false,
              automatic: false,
              autoProjectId: null,
              presetProjectId: null,
              dismissed: true,
            });
            return;
          }
          if (outcome.status === "error") {
            const revertedTo = await revertAutoPick();
            const afterRevert = entryOf(key);
            if (afterRevert.seq !== seq || afterRevert.pendingText !== value) return;
            patch(key, {
              outcome: outcome as Outcome,
              settledText: value,
              pendingText: null,
              phase: null,
              ...(autoCleared(revertedTo) ? { autoProjectId: null } : {}),
            });
            return;
          }
          const decision = outcome.decision as Decision;
          if (decision.kind === "project" && decision.confident) {
            const alreadySelected = composerProjectId(composer) === decision.projectId;
            const cancelled = () => {
              const latest = entryOf(key);
              return latest.seq !== seq || !latest.enabled || latest.pendingText !== value;
            };
            // Switching the project remounts plugin surfaces; module state keeps the outcome.
            const selected = alreadySelected || (await selectProject(composer, decision.projectId, 2000, cancelled));
            if (cancelled()) return;
            patch(key, {
              outcome: { status: "ok", decision },
              applied: selected,
              automatic: true,
              autoProjectId: selected ? decision.projectId : replacingAutoProjectId,
              dismissed: false,
              settledText: value,
              pendingText: null,
              phase: null,
            });
            return;
          }
          const revertedTo = await revertAutoPick();
          const afterRevert = entryOf(key);
          if (afterRevert.seq !== seq || afterRevert.pendingText !== value) return;
          patch(key, {
            outcome: { status: "ok", decision },
            settledText: value,
            pendingText: null,
            phase: null,
            ...(autoCleared(revertedTo) ? { autoProjectId: null } : {}),
          });
        },
        (cause: unknown) => {
          const atAnswer = entryOf(key);
          if (atAnswer.seq !== seq || atAnswer.pendingText !== value) return;
          void revertAutoPick().then((revertedTo) => {
            const afterRevert = entryOf(key);
            if (afterRevert.seq !== seq || afterRevert.pendingText !== value) return;
            patch(key, {
              settledText: value,
              pendingText: null,
              phase: null,
              ...(autoCleared(revertedTo) ? { autoProjectId: null } : {}),
              outcome: {
                status: "error",
                error: { kind: "unknown", message: cause instanceof Error ? cause.message : String(cause) },
              },
            });
          });
        },
      );
    },
    [composer, key, rpc],
  );

  // Sending clears the pending check so a late answer never sets a project on the next draft.
  useEffect(() => {
    if (!isNewThread) return;
    return composer.onSubmitted(() => {
      const current = entryOf(key);
      if (current.pendingText === null && current.settledText === null && current.outcome === null) return;
      const nextPresetProjectId = composerProjectId(composer);
      patch(key, {
        seq: current.seq + 1,
        phase: null,
        phaseStartedAt: 0,
        phaseDurationMs: 0,
        pendingText: null,
        settledText: null,
        outcome: null,
        applied: false,
        automatic: false,
        autoProjectId: null,
        presetProjectId: nextPresetProjectId,
        dismissed: false,
        confirmRepo: null,
      });
    });
  }, [composer, isNewThread, key]);

  const autoOwned = selectedRealProjectId !== null && selectedRealProjectId === entry.autoProjectId;
  const presetOwned =
    config?.routeSelectedProject === true &&
    selectedRealProjectId !== null &&
    selectedRealProjectId === entry.presetProjectId;
  const lockedProjectId =
    selectedRealProjectId !== null && !autoOwned && !presetOwned ? selectedRealProjectId : null;

  // Debounce typing into one decision request per settled prompt.
  useEffect(() => {
    if (!isNewThread || !configured || !entry.enabled) return;
    if (text === "") {
      const current = entryOf(key);
      if (current.pendingText !== null || current.settledText !== null || current.outcome !== null) {
        patch(key, {
          phase: null,
          phaseStartedAt: 0,
          phaseDurationMs: 0,
          pendingText: null,
          settledText: null,
          outcome: null,
          applied: false,
          automatic: false,
          autoProjectId: null,
          dismissed: false,
          confirmRepo: null,
        });
      }
      return;
    }
    // A real project picked manually is the choice; a router pick or a preselected one is rechecked on edits.
    if (lockedProjectId !== null) return;
    const current = entryOf(key);
    if (current.pendingText === text || current.settledText === text) return;
    const wait = routeDelayMs({
      now: Date.now(),
      lastStartedAt: entryOf(key).lastRouteAt,
      throttleMs: config?.throttleMs ?? 15000,
      debounceMs,
    });
    patch(key, {
      pendingText: text,
      phase: "waiting",
      phaseStartedAt: Date.now(),
      phaseDurationMs: wait,
      outcome: null,
      applied: false,
      automatic: false,
      dismissed: false,
    });
    const timer = setTimeout(() => route(text), wait);
    return () => {
      clearTimeout(timer);
      const after = entryOf(key);
      if (after.phase === "waiting" && after.pendingText === text) {
        patch(key, { phase: null, phaseStartedAt: 0, phaseDurationMs: 0, pendingText: null });
      }
    };
  }, [config?.throttleMs, configured, debounceMs, entry.enabled, isNewThread, key, lockedProjectId, route, text]);

  if (!isNewThread || config === null) return <div ref={rootRef} />;

  const applyDecision = (decision: Decision, projectId: string, projectName: string) => {
    const next: Decision = { ...decision, kind: "project", localRepo: null, projectId, projectName };
    const seq = entryOf(key).seq;
    const settled = entryOf(key).settledText;
    const cancelled = () => {
      const latest = entryOf(key);
      return latest.seq !== seq || !latest.enabled || latest.pendingText !== null || latest.settledText !== settled;
    };
    void selectProject(composer, projectId, 3000, cancelled).then((selected) => {
      if (cancelled()) return;
      patch(key, {
        applied: selected,
        automatic: false,
        autoProjectId: null,
        presetProjectId: null,
        dismissed: false,
        outcome: { status: "ok", decision: next },
      });
    });
  };

  const clearProject = () => {
    const personal = loadedConfig?.personalProjectId ?? null;
    if (personal === null) return;
    const seq = entryOf(key).seq;
    const settled = entryOf(key).settledText;
    const cancelled = () => {
      const latest = entryOf(key);
      return latest.seq !== seq || !latest.enabled || latest.pendingText !== null || latest.settledText !== settled;
    };
    void selectProject(composer, personal, 2000, cancelled).then((cleared) => {
      if (cleared && !cancelled()) {
        patch(key, {
          applied: false,
          automatic: false,
          autoProjectId: null,
          presetProjectId: null,
          dismissed: true,
        });
      }
    });
  };

  // shortcut: bb's native project picker button, time to upgrade when the SDK can open the picker
  const openProjectPicker = () => {
    const root = rootRef.current?.closest<HTMLElement>("[data-app-composer]") ?? null;
    root?.querySelector<HTMLElement>('button[aria-label^="Project:"]')?.click();
  };

  const chooseLocalRepo = (repo: LocalRepo) => {
    patch(key, { confirmRepo: { repo, name: repo.name, busy: false, error: null } });
  };

  const confirmCreateProject = () => {
    const pending = entryOf(key).confirmRepo;
    if (pending === null || pending.busy) return;
    const name = pending.name.trim();
    if (name === "") return;
    patch(key, { confirmRepo: { ...pending, busy: true, error: null } });
    void rpc.call("createProject", { hostId: pending.repo.hostId, path: pending.repo.path, name }).then(
      (result) => {
        const after = entryOf(key);
        if (after.confirmRepo === null || after.confirmRepo.repo.path !== pending.repo.path) return;
        if (result.status === "error") {
          patch(key, { confirmRepo: { ...pending, busy: false, error: result.error.message } });
          return;
        }
        const current = after.outcome;
        const base: Decision =
          current !== null && current.status === "ok"
            ? current.decision
            : {
                kind: "project",
                projectId: result.projectId,
                projectName: result.projectName,
                localRepo: null,
                confidence: 1,
                confident: true,
                threshold: config?.threshold ?? 0.8,
                probabilities: [],
                model: "",
                latencyMs: 0,
              };
        const decision: Decision = {
          ...base,
          kind: "project",
          projectId: result.projectId,
          projectName: result.projectName,
          localRepo: null,
        };
        const cancelled = () => {
          const latest = entryOf(key);
          return latest.confirmRepo === null || latest.confirmRepo.repo.path !== pending.repo.path;
        };
        void selectProject(composer, result.projectId, 8000, cancelled).then((selected) => {
          if (cancelled()) return;
          patch(key, {
            confirmRepo: null,
            applied: selected,
            automatic: false,
            autoProjectId: null,
            presetProjectId: null,
            dismissed: false,
            outcome: { status: "ok", decision },
          });
        });
      },
      (cause: unknown) => {
        const after = entryOf(key);
        if (after.confirmRepo === null || after.confirmRepo.repo.path !== pending.repo.path) return;
        patch(key, {
          confirmRepo: {
            ...pending,
            busy: false,
            error: cause instanceof Error ? cause.message : String(cause),
          },
        });
      },
    );
  };

  let content: React.ReactNode = null;

  if (configured && entry.enabled && entry.confirmRepo !== null) {
    content = (
      <ConfirmRepoCard
        pending={entry.confirmRepo}
        onName={(name) => {
          const current = entryOf(key).confirmRepo;
          if (current !== null && !current.busy) patch(key, { confirmRepo: { ...current, name } });
        }}
        onCancel={() => patch(key, { confirmRepo: null })}
        onConfirm={confirmCreateProject}
      />
    );
  } else if (!configured) {
    if (config.autoPick || text !== "") {
      content = (
        <BannerCard
          icon={<Icon name="FolderSearch" className="size-4" />}
          title="Project Router isn't set up yet"
          subtitle="Add a System One decision model (endpoint, model and API key) to pick the project from your prompt."
        >
          <Button type="button" size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => navigate.experimental_toSettings()}>
            <Icon name="Settings" className="size-3.5" />
            Open settings
          </Button>
        </BannerCard>
      );
    }
  } else if (entry.enabled) {
    const outcome = entry.outcome;
    if (entry.pendingText !== null) {
      content =
        entry.phase === "waiting" ? (
          entry.phaseDurationMs > debounceMs ? (
            <BannerCard
              icon={<Icon name="Clock" className="size-4" />}
              title="Waiting for the routing throttle…"
              subtitle={`${entry.autoProjectId !== null ? "Rechecking the auto-selected project" : "Next decision check can start"} when the ring is full (${Math.round(entry.phaseDurationMs / 100) / 10} s) — you can send now`}
            />
          ) : (
            <BannerCard
              icon={<Icon name="Clock" className="size-4" />}
              title="Waiting for a typing pause…"
              subtitle={
                entry.autoProjectId !== null
                  ? "Project was auto-selected for the previous prompt — rechecking this one once you stop typing; you can send now"
                  : "Project Router checks this draft once you stop typing — you can send now"
              }
            />
          )
        ) : (
          <BannerCard
            icon={<ActivityMotion motion="spin" icon="FolderSearch" iconClassName="size-4" />}
            title="Asking the decision model which project fits…"
            subtitle="Waiting for the answer — you can send now"
          />
        );
    } else if (outcome === null) {
      content = null;
    } else if (outcome.status === "error") {
      const copy = errorCopy(outcome.error);
      content = (
        <BannerCard
          tone="error"
          icon={<Icon name="AlertCircle" className="size-4" />}
          title={copy.title}
          subtitle={copy.hint}
        >
          <p className="text-xs text-muted-foreground">{outcome.error.message}</p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2.5 text-xs"
              onClick={() => {
                if (text !== "") route(text);
              }}
            >
              <Icon name="ArrowReloadHorizontal" className="size-3.5" />
              Retry
            </Button>
            {outcome.error.kind === "auth" ||
            outcome.error.kind === "setup" ||
            outcome.error.kind === "endpoint" ||
            outcome.error.kind === "response" ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2.5 text-xs"
                onClick={() => navigate.experimental_toSettings()}
              >
                <Icon name="Settings" className="size-3.5" />
                Open settings
              </Button>
            ) : null}
          </div>
        </BannerCard>
      );
    } else if (entry.dismissed && outcome.decision.kind === "project") {
      content = null;
    } else {
      content = (
        <DecisionCard
          decision={outcome.decision}
          applied={entry.applied}
          automatic={entry.automatic}
          canClear={loadedConfig?.personalProjectId != null}
          onUse={applyDecision}
          onChooseRepo={chooseLocalRepo}
          onClear={clearProject}
          onChange={openProjectPicker}
        />
      );
    }
  }

  return <div ref={rootRef}>{content}</div>;
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "project-router",
    scopes: ["new-thread"],
    actions: [{ id: "toggle", component: RouterToggle }],
    banners: [{ id: "pick", chrome: "bare", component: RouterBanner }],
  });
  app.slots.settingsSection({
    id: "config",
    title: "Project Router settings",
    description: "Configure project routing, the decision model, and debounce and routing throttle timings.",
    component: ProjectRouterConfig,
  });
});
