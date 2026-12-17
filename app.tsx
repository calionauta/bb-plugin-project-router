import { useCallback, useEffect, useSyncExternalStore } from "react";
import { definePluginApp, useComposer, useRpc } from "@get-bb/plugin-sdk/app";
import type { Decision } from "./lib/decision.ts";
import type { rpcContract } from "./server.ts";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { TooltipContent, TooltipProvider, TooltipRoot, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

type PluginConfig = { autoPick: boolean; personalProjectId: string | null };

type Entry = {
  enabled: boolean;
  /** The user pressed the toggle, so the autoPick setting no longer decides `enabled`. */
  userToggled: boolean;
  status: "idle" | "pending" | "error" | "done";
  result: Decision | null;
  applied: boolean;
  error: string | null;
  /** Last prompt text a route was requested for. */
  lastText: string;
  /** Last project this plugin put in the picker. */
  lastAuto: string | null;
  /** The composer's project before this plugin touched it. */
  initialProject: string | null;
  /** Increments per request so a stale answer is dropped. */
  seq: number;
};

const EMPTY: Entry = {
  enabled: false,
  userToggled: false,
  status: "idle",
  result: null,
  applied: false,
  error: null,
  lastText: "",
  lastAuto: null,
  initialProject: null,
  seq: 0,
};

// Composer state lives outside React: switching the project remounts plugin surfaces.
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let pluginConfig: PluginConfig | null = null;
let configLoading = false;

function emit() {
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function entryOf(key: string): Entry {
  return entries.get(key) ?? EMPTY;
}
function patch(key: string, next: Partial<Entry>) {
  entries.set(key, { ...entryOf(key), ...next });
  emit();
}

function loadConfig(rpc: ReturnType<typeof useRpc<typeof rpcContract>>) {
  if (pluginConfig !== null || configLoading) return;
  configLoading = true;
  rpc.call("config", {}).then(
    (config) => {
      pluginConfig = { autoPick: config.autoPick, personalProjectId: config.personalProjectId };
      for (const [key, entry] of entries) {
        if (!entry.userToggled) entries.set(key, { ...entry, enabled: config.autoPick });
      }
      emit();
    },
    () => {
      configLoading = false;
    },
  );
}

function applyResult(key: string, composer: ReturnType<typeof useComposer>, result: Decision) {
  patch(key, { applied: true, lastAuto: result.projectId });
  void composer.setSelection({ projectId: result.projectId }).catch(() => {});
}

function useEntry(key: string): Entry {
  return useSyncExternalStore(subscribe, () => entryOf(key), () => EMPTY);
}

function RouterToggle() {
  const composer = useComposer();
  const key = composer.key;
  const entry = useEntry(key);
  const label = entry.enabled
    ? "Project Router is on: picks this thread's project from the prompt"
    : "Project Router is off: click to pick this thread's project from the prompt";
  return (
    <TooltipProvider delayDuration={250}>
      <TooltipRoot>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={label}
            aria-pressed={entry.enabled}
            className={cn("size-8 text-muted-foreground", entry.enabled && "text-foreground")}
            onClick={() => {
              const next = !entryOf(key).enabled;
              patch(key, {
                enabled: next,
                userToggled: true,
                ...(next ? {} : { status: "idle", result: null, error: null, lastText: "", applied: false }),
              });
            }}
          >
            <Icon name="FolderSearch" className="size-4" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="top">{label}</TooltipContent>
      </TooltipRoot>
    </TooltipProvider>
  );
}

function RouterBanner() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const key = composer.key;
  const entry = useEntry(key);
  const isNewThread = composer.scope.kind === "new-thread";
  const text = composer.text.trim();
  const selectedProject = composer.selection?.projectId ?? null;

  useEffect(() => {
    if (!isNewThread) return;
    loadConfig(rpc);
    if (!entries.has(key)) {
      entries.set(key, { ...EMPTY, enabled: pluginConfig?.autoPick ?? false, initialProject: selectedProject });
      emit();
      return;
    }
    const current = entryOf(key);
    if (current.initialProject === null && current.lastAuto === null && selectedProject !== null) {
      patch(key, { initialProject: selectedProject });
    }
  }, [isNewThread, key, rpc, selectedProject]);

  const route = useCallback(
    (value: string) => {
      const seq = entryOf(key).seq + 1;
      patch(key, { status: "pending", error: null, lastText: value, seq });
      void rpc.call("route", { text: value }).then(
        (result) => {
          const current = entryOf(key);
          if (current.seq !== seq) return;
          const selection = composer.selection?.projectId ?? null;
          const personal = pluginConfig?.personalProjectId ?? null;
          const decisionChanged = current.lastAuto !== result.projectId;
          const ownsPicker = current.lastAuto !== null && selection === current.lastAuto;
          const startsUnassigned = personal !== null && current.initialProject === personal && selection === personal;
          const canApply = decisionChanged && (selection === null || ownsPicker || startsUnassigned);
          if (result.confident && canApply) {
            entries.set(key, { ...current, result, status: "done", applied: true, lastAuto: result.projectId });
            emit();
            void composer.setSelection({ projectId: result.projectId }).catch(() => {});
            return;
          }
          patch(key, { result, status: "done", applied: false });
        },
        (cause: unknown) => {
          if (entryOf(key).seq !== seq) return;
          patch(key, {
            status: "error",
            error: cause instanceof Error ? cause.message : String(cause),
            applied: false,
          });
        },
      );
    },
    [composer, key, rpc],
  );

  useEffect(() => {
    if (!entry.enabled || !isNewThread) return;
    if (text === "") {
      const current = entryOf(key);
      if (current.lastText !== "" || current.status !== "idle" || current.result !== null || current.error !== null) {
        patch(key, { status: "idle", result: null, error: null, lastText: "", applied: false });
      }
      return;
    }
    if (entryOf(key).lastText === text) return;
    const timer = setTimeout(() => route(text), 600);
    return () => clearTimeout(timer);
  }, [entry.enabled, isNewThread, text, key, route]);

  if (!isNewThread || !entry.enabled) return null;

  const result = entry.result;
  const pct = result === null ? 0 : Math.round(result.confidence * 100);
  const top =
    result === null
      ? ""
      : result.probabilities
          .slice(0, 2)
          .map((p) => `${p.name} ${Math.round(p.probability * 100)}%`)
          .join(" · ");

  return (
    <div className="flex flex-wrap items-center gap-2 px-1 text-xs text-muted-foreground">
      {entry.status === "pending" ? <span>Project Router: asking the decision model…</span> : null}
      {entry.status === "error" ? (
        <span className="text-destructive">Project Router: {entry.error}</span>
      ) : null}
      {entry.status === "done" && result !== null ? (
        <>
          {result.confident ? (
            <span>
              Project Router {entry.applied ? "picked" : "suggests"}{" "}
              <strong className="font-medium text-foreground">{result.projectName}</strong> · confidence {pct}% ·{" "}
              {result.latencyMs} ms
            </span>
          ) : (
            <span>
              Project Router is not sure (<strong className="font-medium text-foreground">{pct}%</strong> below{" "}
              {Math.round(result.threshold * 100)}%): {top}
            </span>
          )}
          {!entry.applied ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={() => applyResult(key, composer, result)}
            >
              Use {result.projectName}
            </Button>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "project-router",
    scopes: ["new-thread"],
    actions: [{ id: "toggle", component: RouterToggle }],
    banners: [{ id: "pick", component: RouterBanner }],
  });
});
