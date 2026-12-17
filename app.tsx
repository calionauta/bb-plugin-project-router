import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { definePluginApp, useBbNavigate, useComposer, useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { ActivityMotion } from "@/components/ui/activity-motion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { PhaseRing } from "@/components/ui/phase-ring";
import { TooltipContent, TooltipProvider, TooltipRoot, TooltipTrigger } from "@/components/ui/tooltip";
import { cn, routeDelayMs } from "@/lib/utils";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

type ErrorKind = "setup" | "auth" | "quota" | "timeout" | "network" | "endpoint" | "server" | "response" | "unknown";
type RouteError = { kind: ErrorKind; message: string };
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
  holdSend: boolean;
  suggestLocalRepos: boolean;
  threshold: number;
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

function errorCopy(error: RouteError): { title: string; hint: string } {
  switch (error.kind) {
    case "auth":
      return {
        title: "The decision endpoint rejected the API key",
        hint: "Update the Decision API key in Settings → Project Router.",
      };
    case "quota":
      return {
        title: "The decision model has no quota left",
        hint: "Top up the account or switch keys, then press Retry.",
      };
    case "timeout":
      return { title: "The decision model didn't answer in time", hint: "Retry; the endpoint may be busy." };
    case "network":
      return { title: "Couldn't reach the decision endpoint", hint: "Check the base URL and that the gateway is running." };
    case "setup":
      return { title: "Project Router needs setup", hint: "Add the decision model in Settings → Project Router." };
    case "endpoint":
      return { title: "The decision endpoint refused the request", hint: "Check the base URL and model id in Settings." };
    case "server":
      return { title: "The decision endpoint failed", hint: "Retry in a moment." };
    case "response":
      return {
        title: "The decision answer wasn't readable",
        hint: "Check that the endpoint speaks System One and the model id exists.",
      };
    default:
      return { title: "Project Router failed", hint: "Retry, or check the settings." };
  }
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

const SUBMIT_SELECTOR = 'button[type="submit"][data-promptbox-submit-action]';
const EDITOR_SELECTOR = "[data-promptbox-editor-content]";
const TYPEAHEAD_SELECTOR = "[data-promptbox-typeahead-menu]";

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

const ROUTE_DEBOUNCE_MS = 350;

function RouterToggle() {
  const composer = useComposer();
  const key = composer.key;
  const entry = useLiveEntry(key);
  const config = useConfig();
  const configured = config?.configured === true;
  const enabled = configured && entry.enabled;
  const pauseMs = entry.phaseDurationMs > 0 ? entry.phaseDurationMs : ROUTE_DEBOUNCE_MS;
  const seconds = Math.round(pauseMs / 100) / 10;
  const throttled = pauseMs > ROUTE_DEBOUNCE_MS;
  const title = `Project Router — ${
    config === null ? "loading" : !configured ? "not set up" : enabled ? "on" : "off"
  }`;
  const description =
    config === null
      ? "Loading its settings…"
      : !configured
        ? "Add a decision model in settings."
        : !enabled
          ? "Click to pick this thread's project from the prompt."
          : "Picks this thread's project from the prompt. Click to mute for this composer.";
  let status: string | null = null;
  if (enabled && entry.phase !== null) {
    status =
      entry.phase === "waiting"
        ? throttled
          ? `Routing throttle cooldown — the ring fills over ${seconds} s until the next decision check can start. Sending waits.`
          : `Waiting for a typing pause — the ring fills over ${seconds} s until routing starts. Sending waits.`
        : "Asking the decision model which project fits… The ring spins while the answer is pending; sending waits until the picker is set.";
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
              disabled={!configured}
              className={cn("relative size-8 text-muted-foreground", enabled && "text-foreground")}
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
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-[19rem] p-2.5">
          <div className="space-y-1.5">
            <div>
              <div className="font-medium text-foreground">{title}</div>
              <div className="mt-0.5 text-muted-foreground">{description}</div>
            </div>
            {status === null ? null : (
              <div className="space-y-0.5 border-t border-border pt-1.5">
                <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Now</div>
                <div className="text-foreground/90">{status}</div>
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
  const holdRef = useRef(false);

  const key = composer.key;
  const entry = useLiveEntry(key);
  const config = useConfig();
  const scope = composer.scope;
  const isNewThread = scope.kind === "new-thread";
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
    entries.set(key, { ...EMPTY, enabled: loadedConfig?.autoPick ?? false });
    emit();
  }, [isNewThread, key]);

  // A manual change or clear in the composer picker ends the automatic pick's claim on it.
  useEffect(() => {
    if (!isNewThread) return;
    const current = entryOf(key);
    const outcome = current.outcome;
    if (!current.applied || outcome === null || outcome.status !== "ok") return;
    const decision = outcome.decision;
    if (decision.kind !== "project") return;
    if ((composer.selection?.projectId ?? null) !== decision.projectId) {
      patch(key, { applied: false, automatic: false, dismissed: true });
    }
  }, [isNewThread, key, composer.selection?.projectId]);

  const route = useCallback(
    (value: string) => {
      const current = entryOf(key);
      const seq = current.seq + 1;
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
      const projectId = composer.selection?.projectId ?? null;
      // The RPC caps prompt text at 4000 characters; keep the full draft text as the settled key.
      void rpc.call("route", {
        text: value.slice(0, 4000),
        ...(hostId !== null ? { hostId } : {}),
        ...(projectId !== null ? { projectId } : {}),
      }).then(
        async (outcome) => {
          const atAnswer = entryOf(key);
          if (atAnswer.seq !== seq || atAnswer.pendingText !== value) return;
          if (outcome.status === "error") {
            patch(key, { outcome: outcome as Outcome, settledText: value, pendingText: null, phase: null });
            return;
          }
          const decision = outcome.decision as Decision;
          if (decision.kind === "project" && decision.confident) {
            const alreadySelected = (composer.selection?.projectId ?? null) === decision.projectId;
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
              dismissed: false,
              settledText: value,
              pendingText: null,
              phase: null,
            });
            return;
          }
          patch(key, { outcome: { status: "ok", decision }, settledText: value, pendingText: null, phase: null });
        },
        (cause: unknown) => {
          const atAnswer = entryOf(key);
          if (atAnswer.seq !== seq || atAnswer.pendingText !== value) return;
          patch(key, {
            settledText: value,
            pendingText: null,
            phase: null,
            outcome: {
              status: "error",
              error: { kind: "unknown", message: cause instanceof Error ? cause.message : String(cause) },
            },
          });
        },
      );
    },
    [composer, key, rpc],
  );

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
          dismissed: false,
          confirmRepo: null,
        });
      }
      return;
    }
    const current = entryOf(key);
    if (current.pendingText === text || current.settledText === text) return;
    const wait = routeDelayMs({
      now: Date.now(),
      lastStartedAt: entryOf(key).lastRouteAt,
      throttleMs: config?.throttleMs ?? 15000,
      debounceMs: ROUTE_DEBOUNCE_MS,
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
  }, [config?.throttleMs, configured, entry.enabled, isNewThread, key, route, text]);

  const holding =
    configured && isNewThread && entry.enabled && (config?.holdSend ?? true) && text !== "" && (entry.pendingText !== null || entry.settledText !== text);

  // The SDK cannot hold a composer's send; block Enter and clicks while the decision for this text is in flight.
  // shortcut: bb's composer DOM selectors, time to upgrade when the SDK grows a send guard
  holdRef.current = holding;
  useEffect(() => {
    if (!isNewThread) return;
    const root = rootRef.current?.closest<HTMLElement>("[data-app-composer]") ?? null;
    if (root === null) return;
    const block = (event: Event) => {
      if (!holdRef.current) return;
      event.preventDefault();
      event.stopPropagation();
    };
    const onSubmitKey = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.shiftKey) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (!(event.target instanceof Element) || event.target.closest(EDITOR_SELECTOR) === null) return;
      if (document.querySelector(TYPEAHEAD_SELECTOR) !== null) return;
      if (window.matchMedia("(pointer: coarse)").matches) return;
      block(event);
    };
    const onButton = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(SUBMIT_SELECTOR) !== null) block(event);
    };
    const onPointerUp = (event: PointerEvent) => {
      if (event.pointerType === "touch") onButton(event);
    };
    root.addEventListener("keydown", onSubmitKey, true);
    root.addEventListener("submit", block, true);
    root.addEventListener("click", onButton, true);
    root.addEventListener("pointerup", onPointerUp, true);
    return () => {
      root.removeEventListener("keydown", onSubmitKey, true);
      root.removeEventListener("submit", block, true);
      root.removeEventListener("click", onButton, true);
      root.removeEventListener("pointerup", onPointerUp, true);
    };
  }, [isNewThread]);

  // Dim the send button while the draft's project is still being decided.
  useEffect(() => {
    const root = rootRef.current?.closest<HTMLElement>("[data-app-composer]") ?? null;
    const button = root?.querySelector<HTMLElement>(SUBMIT_SELECTOR) ?? null;
    if (button === null) return;
    const previousTitle = button.title;
    const previousCursor = button.style.cursor;
    if (holding) {
      button.setAttribute("aria-disabled", "true");
      button.setAttribute("disabled", "");
      button.style.opacity = "0.45";
      button.style.cursor = "not-allowed";
      button.title =
        entry.phase === "waiting"
          ? entry.phaseDurationMs > ROUTE_DEBOUNCE_MS
            ? "Waiting for the routing throttle before Project Router asks the decision model — sending waits"
            : "Waiting for a typing pause before Project Router asks the decision model — sending waits"
          : "Asking the decision model which project fits — sending waits for the answer";
    }
    return () => {
      button.removeAttribute("aria-disabled");
      button.removeAttribute("disabled");
      button.style.opacity = "";
      button.style.cursor = previousCursor;
      button.title = previousTitle;
    };
  }, [entry.phase, holding]);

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
      if (cleared && !cancelled()) patch(key, { applied: false, automatic: false, dismissed: true });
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
          entry.phaseDurationMs > ROUTE_DEBOUNCE_MS ? (
            <BannerCard
              icon={<Icon name="Clock" className="size-4" />}
              title="Waiting for the routing throttle…"
              subtitle={`Next decision check can start when the ring is full (${Math.round(entry.phaseDurationMs / 100) / 10} s) — sending waits until the picker is decided`}
            />
          ) : (
            <BannerCard
              icon={<Icon name="Clock" className="size-4" />}
              title="Waiting for a typing pause…"
              subtitle="Project Router checks this draft once you stop typing — sending waits until the picker is decided"
            />
          )
        ) : (
          <BannerCard
            icon={<ActivityMotion motion="spin" icon="FolderSearch" iconClassName="size-4" />}
            title="Asking the decision model which project fits…"
            subtitle="Waiting for the answer — sending waits until the picker is set"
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

function SettingsStatus() {
  const rpc = useRpc<typeof rpcContract>();
  const settings = useSettings();
  const [config, setConfig] = useState<PluginConfig | null>(null);
  const [probe, setProbe] = useState<
    { state: "idle" } | { state: "running" } | { state: "done"; ok: boolean; latencyMs: number | null; error: RouteError | null }
  >({ state: "idle" });

  const load = useCallback(() => {
    void rpc.call("config", {}).then(
      (next) => setConfig(next as PluginConfig),
      () => {},
    );
  }, [rpc]);

  // Re-read the status whenever a setting changes above, and drop a stale probe result.
  const settingsKey = JSON.stringify(settings.values ?? {});
  useEffect(() => {
    setProbe({ state: "idle" });
    load();
  }, [load, settingsKey]);
  useEffect(() => {
    window.addEventListener("focus", load);
    // Secret settings are not in useSettings().values, so poll while this page is open to catch saved keys.
    const timer = window.setInterval(load, 2500);
    return () => {
      window.removeEventListener("focus", load);
      window.clearInterval(timer);
    };
  }, [load]);

  const runCheck = () => {
    setProbe({ state: "running" });
    void rpc.call("check", {}).then(
      (result) => {
        setProbe({ state: "done", ok: result.ok, latencyMs: result.latencyMs, error: result.error as RouteError | null });
        load();
      },
      (cause: unknown) => {
        setProbe({
          state: "done",
          ok: false,
          latencyMs: null,
          error: { kind: "unknown", message: cause instanceof Error ? cause.message : String(cause) },
        });
        load();
      },
    );
  };

  const failingError =
    probe.state === "done" && !probe.ok
      ? probe.error
      : config?.health.state === "error" && config.health.error !== null && probe.state === "idle"
        ? config.health.error
        : null;

  return (
    <div className="space-y-4 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">Connection</span>
            {config === null ? null : !config.configured ? (
              <Badge variant="outline">Not set up</Badge>
            ) : config.health.state === "error" ? (
              <Badge variant="destructive" className="gap-1">
                <Icon name="AlertCircle" className="size-3" />
                Failing
              </Badge>
            ) : config.health.state === "ok" ? (
              <Badge variant="secondary" className="gap-1">
                <Icon name="CircleCheck" className="size-3" />
                Connected
              </Badge>
            ) : (
              <Badge variant="outline">Not tested yet</Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {config === null
              ? "Reading the plugin configuration…"
              : !config.configured
                ? "Set the Decision API key below to start picking projects from prompts."
                : config.health.state === "ok"
                  ? `Last answer ${ageLabel(config.health.checkedAt)}.`
                  : config.health.state === "error"
                    ? `Last attempt failed ${ageLabel(config.health.checkedAt)}.`
                    : "Press Test decision model to check the endpoint, model and key."}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={runCheck}
          disabled={probe.state === "running" || config === null || !config.configured}
        >
          {probe.state === "running" ? (
            <ActivityMotion motion="spin" icon="Spinner" iconClassName="size-3.5" />
          ) : (
            <Icon name="ArrowReloadHorizontal" className="size-3.5" />
          )}
          Test decision model
        </Button>
      </div>

      {config === null ? null : (
        <dl className="grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2">
          {[
            ["Endpoint", config.baseUrl || "not set"],
            ["Model", config.model || "not set"],
            ["API key", config.apiKeySet ? "set" : "not set"],
            ["Auto-pick in New thread", config.autoPick ? "on" : "off"],
            ["Hold send while deciding", config.holdSend ? "on" : "off"],
            ["Suggest local repos not in bb", config.suggestLocalRepos ? "on" : "off"],
            ["Threshold", `${config.threshold} — ≥ ${percent(config.threshold)} sets the picker`],
            ["Routing throttle", `${config.throttleMs} ms`],
          ].map(([label, value]) => (
            <div key={label} className="flex items-center justify-between gap-3 border-b border-border/60 py-1.5 last:border-b-0">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="truncate font-mono text-[11px] text-foreground" title={value}>
                {value}
              </dd>
            </div>
          ))}
        </dl>
      )}

      {probe.state === "done" && probe.ok ? (
        <div className="flex items-center gap-2 rounded-lg bg-primary/10 px-3 py-2 text-xs text-foreground">
          <Icon name="CircleCheck" className="size-4 text-primary" />
          Decision model answered in {probe.latencyMs} ms.
        </div>
      ) : null}

      {failingError === null ? null : (
        <div className="space-y-1 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2">
          <div className="flex items-center gap-2 text-xs font-medium text-destructive">
            <Icon name="AlertCircle" className="size-4" />
            {errorCopy(failingError).title}
          </div>
          <p className="text-xs text-muted-foreground">{errorCopy(failingError).hint}</p>
          <p className="font-mono text-[11px] text-muted-foreground">{failingError.message}</p>
        </div>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "project-router",
    scopes: ["new-thread"],
    actions: [{ id: "toggle", component: RouterToggle }],
    banners: [{ id: "pick", chrome: "bare", component: RouterBanner }],
  });
  app.slots.settingsSection({
    id: "status",
    title: "Decision model status",
    description: "Checks the endpoint, model and API key used to pick a project from the prompt.",
    component: SettingsStatus,
  });
});
