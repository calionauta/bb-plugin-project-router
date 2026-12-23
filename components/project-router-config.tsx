import { useCallback, useEffect, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { CONFIG_DEFAULTS, type ConfigKey, type ProjectRouterConfig } from "@/lib/config";
import { routeErrorCopy, type RouteError } from "@/lib/error-copy";
import { ActivityMotion } from "@/components/ui/activity-motion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";

type Confirm = {
  title: string;
  description: string;
  confirmLabel: string;
  destructive?: boolean;
  action: () => void;
};

type StatusConfig = {
  autoPick: boolean;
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

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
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

const INLINE_CODE =
  "rounded-md border border-border/60 bg-muted px-1.5 py-0.5 font-mono text-[0.88em] font-medium text-foreground";

function SettingsSection({
  icon,
  title,
  description,
  action,
  children,
}: {
  icon: string;
  title: string;
  description?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-border/80 bg-card">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 bg-muted/20 px-4 py-3.5">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background text-muted-foreground">
            <Icon name={icon} aria-hidden className="size-4" />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-foreground">{title}</h3>
            {description === undefined ? null : (
              <p className="mt-1 max-w-3xl text-[13px] leading-5 text-muted-foreground">{description}</p>
            )}
          </div>
        </div>
        {action === undefined ? null : <div className="shrink-0">{action}</div>}
      </div>
      <div className="grid gap-4 p-4">{children}</div>
    </section>
  );
}

function InfoCallout({
  tone = "info",
  title,
  children,
}: {
  tone?: "info" | "warning";
  title?: string;
  children: React.ReactNode;
}) {
  const warning = tone === "warning";
  return (
    <div
      className={
        warning
          ? "flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/[0.07] px-3.5 py-3 text-[13px] leading-5 text-amber-800 dark:text-amber-200"
          : "flex items-start gap-2.5 rounded-lg border border-border/70 bg-muted/25 px-3.5 py-3 text-[13px] leading-5 text-muted-foreground"
      }
    >
      <Icon name={warning ? "AlertTriangle" : "Info"} aria-hidden className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 space-y-0.5">
        {title === undefined ? null : <p className="font-medium text-foreground">{title}</p>}
        <div>{children}</div>
      </div>
    </div>
  );
}

function Field({
  label,
  description,
  children,
}: {
  label: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="flex h-full min-w-0 flex-col gap-2">
      <span className="block space-y-1">
        <span className="block text-[13px] font-medium text-foreground">{label}</span>
        {description === undefined ? null : (
          <span className="block text-xs leading-5 text-muted-foreground">{description}</span>
        )}
      </span>
      <span className="mt-auto block">{children}</span>
    </label>
  );
}

function Toggle({
  checked,
  onCheckedChange,
  label,
  description,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  description: string;
}) {
  return (
    <label className="flex items-start gap-3 rounded-lg border border-border/70 bg-background/50 px-3.5 py-3 transition-colors hover:border-border">
      <Checkbox className="mt-0.5" checked={checked} onCheckedChange={(value) => onCheckedChange(value === true)} />
      <span className="min-w-0 space-y-1">
        <span className="block text-[13px] font-medium text-foreground">{label}</span>
        <span className="block text-xs leading-5 text-muted-foreground">{description}</span>
      </span>
    </label>
  );
}

type Probe =
  | { state: "idle" }
  | { state: "running" }
  | { state: "done"; ok: boolean; latencyMs: number | null; error: RouteError | null };

function DecisionStatus() {
  const rpc = useRpc<typeof rpcContract>();
  const [config, setConfig] = useState<StatusConfig | null>(null);
  const [probe, setProbe] = useState<Probe>({ state: "idle" });

  const load = useCallback(() => {
    void rpc.call("config", {}).then(
      (next) => setConfig(next as StatusConfig),
      () => {},
    );
  }, [rpc]);

  useEffect(() => {
    load();
    window.addEventListener("focus", load);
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
          error: { kind: "unknown", message: errorMessage(cause) },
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
    <div className="overflow-hidden rounded-xl border border-border/80 bg-card">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border/60 bg-muted/20 px-4 py-3.5">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background text-muted-foreground">
              <Icon name="Target" aria-hidden className="size-4" />
            </span>
            <span className="text-sm font-semibold text-foreground">Decision model</span>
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
          <p className="max-w-3xl pl-11 text-[13px] leading-5 text-muted-foreground">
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
          className="h-8 gap-1.5 text-xs"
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

      <div className="grid gap-4 p-4">
        {config === null ? null : (
          <dl className="grid gap-x-6 gap-y-2 rounded-lg border border-border/70 bg-background/50 px-3.5 py-3 text-[13px] sm:grid-cols-2">
            {[
              ["Endpoint", config.baseUrl || "not set"],
              ["Model", config.model || "not set"],
              ["API key", config.apiKeySet ? "set" : "not set"],
              ["Auto-pick in New thread", config.autoPick ? "on" : "off"],
              ["Suggest local repos", config.suggestLocalRepos ? "on" : "off"],
              ["Threshold", `${config.threshold} — ≥ ${percent(config.threshold)} sets the picker`],
              ["Debounce", `${config.debounceMs} ms`],
              ["Routing throttle", `${config.throttleMs} ms`],
            ].map(([label, value]) => (
              <div key={label} className="flex items-baseline justify-between gap-3 border-border/50 sm:border-b sm:pb-1.5">
                <dt className="shrink-0 text-muted-foreground">{label}</dt>
                <dd className="min-w-0 truncate text-right font-mono text-xs font-medium text-foreground" title={value}>
                  {value}
                </dd>
              </div>
            ))}
          </dl>
        )}

        {probe.state === "done" && probe.ok ? (
          <div className="flex items-center gap-2 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-3.5 py-3 text-[13px] text-foreground">
            <Icon name="CircleCheck" className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            System One answered in {probe.latencyMs} ms — endpoint, model and key are working.
          </div>
        ) : null}

        {failingError === null ? null : (
          <div className="space-y-1.5 rounded-lg border border-destructive/40 bg-destructive/5 px-3.5 py-3">
            <div className="flex items-center gap-2 text-[13px] font-medium text-destructive">
              <Icon name="AlertCircle" className="size-4 shrink-0" />
              {routeErrorCopy(failingError).title}
            </div>
            <p className="text-[13px] leading-5 text-muted-foreground">
              {routeErrorCopy(failingError).hint}
            </p>
            <p className="break-words rounded-md bg-muted/50 px-2 py-1 font-mono text-xs text-muted-foreground">
              {failingError.message}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

export function ProjectRouterConfig() {
  const rpc = useRpc<typeof rpcContract>();
  const [draft, setDraft] = useState<ProjectRouterConfig | null>(null);
  const [saved, setSaved] = useState<ProjectRouterConfig | null>(null);
  const [apiKeySet, setApiKeySet] = useState(false);
  const [apiKeyDraft, setApiKeyDraft] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [confirm, setConfirm] = useState<Confirm | null>(null);

  const load = useCallback(() => {
    setLoadError(null);
    void rpc.call("config_get", null).then(
      (next) => {
        setDraft(next.values as ProjectRouterConfig);
        setSaved(next.values as ProjectRouterConfig);
        setApiKeySet(next.apiKeySet);
        setApiKeyDraft(null);
      },
      (cause: unknown) => setLoadError(errorMessage(cause)),
    );
  }, [rpc]);

  useEffect(() => {
    load();
  }, [load]);

  const update = <K extends ConfigKey>(key: K, value: ProjectRouterConfig[K]) => {
    setDraft((previous) => (previous === null ? previous : { ...previous, [key]: value }));
    setSavedNotice(false);
  };

  const dirty =
    draft !== null &&
    saved !== null &&
    (JSON.stringify(draft) !== JSON.stringify(saved) || apiKeyDraft !== null);

  const save = () => {
    if (draft === null) return;
    setBusy("save");
    setActionError(null);
    const input = apiKeyDraft === null ? { values: draft } : { values: draft, apiKey: apiKeyDraft };
    void rpc.call("config_save", input as never).then(
      (next) => {
        setDraft(next.values as ProjectRouterConfig);
        setSaved(next.values as ProjectRouterConfig);
        setApiKeySet(next.apiKeySet);
        setApiKeyDraft(null);
        setBusy(null);
        setSavedNotice(true);
      },
      (cause: unknown) => {
        setBusy(null);
        setActionError(errorMessage(cause));
      },
    );
  };

  const resetAll = () => {
    setBusy("reset-all");
    setActionError(null);
    void rpc.call("config_reset", { all: true, clearApiKey: true }).then(
      (next) => {
        const values = next.values as ProjectRouterConfig;
        setDraft(values);
        setSaved(values);
        setApiKeySet(next.apiKeySet);
        setApiKeyDraft(null);
        setBusy(null);
        setConfirm(null);
        setSavedNotice(true);
      },
      (cause: unknown) => {
        setBusy(null);
        setConfirm(null);
        setActionError(errorMessage(cause));
      },
    );
  };

  if (loadError !== null) {
    return (
      <div className="space-y-3 rounded-xl border border-destructive/40 bg-destructive/5 p-4 text-sm">
        <div className="flex items-start gap-2 text-destructive">
          <Icon name="AlertCircle" className="mt-0.5 size-4 shrink-0" />
          <div>
            <p className="font-medium">Could not load Project Router settings</p>
            <p className="mt-1 text-xs opacity-80">{loadError}</p>
          </div>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={load}>
          Retry
        </Button>
      </div>
    );
  }

  if (draft === null || saved === null) {
    return (
      <div className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">
        Loading Project Router settings…
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-5xl space-y-5 pb-8">
      <div className="flex flex-wrap items-start justify-between gap-4 rounded-xl border border-border/80 bg-card px-5 py-4">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
              <Icon name="Settings" aria-hidden className="size-4.5" />
            </span>
            <h2 className="text-lg font-semibold tracking-tight text-foreground">Project Router settings</h2>
            {dirty ? <Badge variant="secondary">Unsaved changes</Badge> : null}
            {!dirty && savedNotice ? <Badge variant="outline">Saved</Badge> : null}
          </div>
          <p className="text-[13px] leading-5 text-muted-foreground">
            Routing behavior, decision model and local repository suggestions for new threads.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() =>
              setConfirm({
                title: "Reset all settings?",
                description:
                  "This restores every Project Router setting to its default and removes the saved Decision API key. This cannot be undone.",
                confirmLabel: "Reset all",
                destructive: true,
                action: resetAll,
              })
            }
            disabled={busy !== null}
          >
            <Icon name="ArrowReloadHorizontal" className="size-3.5" />
            Reset all
          </Button>
          <Button type="button" size="sm" onClick={save} disabled={!dirty || busy !== null}>
            {busy === "save" ? "Saving…" : "Save changes"}
          </Button>
        </div>
      </div>

      {actionError === null ? null : (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-lg border border-destructive/40 bg-destructive/5 px-3.5 py-3 text-[13px] leading-5 text-destructive"
        >
          <Icon name="AlertCircle" className="mt-0.5 size-3.5 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      <Tabs defaultValue="general">
        <TabsList className="h-auto w-fit max-w-full flex-wrap justify-start gap-1 bg-muted/70 p-1">
          <TabsTrigger value="general" className="h-8 rounded-md px-3.5 text-[13px]">
            General
          </TabsTrigger>
          <TabsTrigger value="decision" className="h-8 rounded-md px-3.5 text-[13px]">
            Decision model
          </TabsTrigger>
        </TabsList>

        <TabsContent value="general" className="mt-4 space-y-4">
          <SettingsSection
            icon="Workflow"
            title="Routing behavior"
            description="Control when Project Router may choose a project while you compose a new thread."
          >
            <Toggle
              label="Run automatically in New thread composers"
              description="The Project Router toggle starts on. Confident picks fill the project picker when the composer starts without a project or with a preselected one. A project you chose yourself is never overwritten — you get a Use button instead."
              checked={draft.autoPick}
              onCheckedChange={(checked) => update("autoPick", checked)}
            />
            <Toggle
              label="Route even when a project is already selected"
              description="BB opens New thread with the last used project selected. With this on, routing runs anyway and a confident pick can replace that preselected project. A project you pick yourself stays authoritative. Turn off to skip routing when the composer already had a project selected."
              checked={draft.routeSelectedProject}
              onCheckedChange={(checked) => update("routeSelectedProject", checked)}
            />
            <Toggle
              label="Offer “Don't work in a project” as an option"
              description="Lets the decision model pick the Personal project when no project fits the prompt."
              checked={draft.includePersonal}
              onCheckedChange={(checked) => update("includePersonal", checked)}
            />
          </SettingsSection>

          <SettingsSection
            icon="Columns"
            title="Local repositories"
            description="Use local git checkouts that are not BB projects yet as routing candidates."
          >
            <Toggle
              label="Suggest local repos that aren't projects yet"
              description="Also considers recent git repositories on this machine that are not in BB. Their name, git remote and a short README excerpt go to the decision endpoint; the file path stays local. Never creates a project without a click."
              checked={draft.suggestLocalRepos}
              onCheckedChange={(checked) => update("suggestLocalRepos", checked)}
            />
          </SettingsSection>
        </TabsContent>

        <TabsContent value="decision" className="mt-4 space-y-4">
          <DecisionStatus />
          <InfoCallout title="TypeSafe System One endpoint">
            Project Router calls <code className={INLINE_CODE}>{`{baseUrl}/systemone`}</code>. This is
            separate from BB&apos;s provider/model picker, so the endpoint, model and key stay explicit
            here. Use <span className="font-medium text-foreground">Test decision model</span> to
            verify the connection or get a friendly diagnosis.
          </InfoCallout>
          <SettingsSection
            icon="Settings"
            title="Decision model connection"
            description="Endpoint and credentials used to choose a project from the prompt."
          >
          <div className="grid gap-3 md:grid-cols-2">
            <Field
              label="Endpoint base URL"
              description="HTTP(S) endpoint serving POST /systemone, e.g. https://api.typesafe.ai/v1"
            >
              <Input
                value={draft.baseUrl}
                onChange={(event) => update("baseUrl", event.target.value)}
              />
            </Field>
            <Field label="Model" description="Classifier model id, e.g. jev-latest">
              <Input
                value={draft.model}
                onChange={(event) => update("model", event.target.value)}
              />
            </Field>
          </div>
          <Field
            label="Decision API key"
            description={
              apiKeySet
                ? "A key is saved. Leave blank to keep it; type a new key to replace it."
                : "Required: without a key the composer cannot pick projects from prompts."
            }
          >
            <span className="flex flex-wrap items-center gap-2">
              <Input
                type="password"
                className="min-w-48 flex-1"
                autoComplete="off"
                value={apiKeyDraft ?? ""}
                placeholder={
                  apiKeyDraft === ""
                    ? "Will be cleared on Save"
                    : apiKeySet
                      ? "•••••••• (leave blank to keep)"
                      : "Enter API key"
                }
                onChange={(event) => {
                  setApiKeyDraft(event.target.value);
                  setSavedNotice(false);
                }}
              />
              {apiKeySet || apiKeyDraft !== null ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-9 max-md:pointer-coarse:h-10"
                  disabled={busy !== null}
                  onClick={() =>
                    setConfirm({
                      title: "Clear the Decision API key?",
                      description:
                        "The key will be removed from Project Router when you press Save changes. Project routing stays off until a key is configured again.",
                      confirmLabel: "Clear key",
                      destructive: true,
                      action: () => {
                        setApiKeyDraft("");
                        setSavedNotice(false);
                        setConfirm(null);
                      },
                    })
                  }
                >
                  Clear key
                </Button>
              ) : null}
            </span>
          </Field>
          </SettingsSection>
          <SettingsSection
            icon="MessageSquare"
            title="Decision rules"
            description="Confidence threshold, request pacing and extra instructions for every routing decision."
          >
          <div className="grid gap-3 md:grid-cols-3">
            <Field
              label="Confidence threshold"
              description="0 to 1; a decision at or above this confidence is treated as confident."
            >
              <Input
                type="number"
                min={0}
                max={1}
                step={0.05}
                value={draft.threshold}
                onChange={(event) => update("threshold", Number(event.target.value))}
              />
            </Field>
            <Field
              label="Debounce (ms)"
              description="Pause after you stop typing before checking the composer prompt; 150–5000 ms."
            >
              <Input
                type="number"
                min={150}
                max={5000}
                value={draft.debounceMs}
                onChange={(event) => update("debounceMs", Number(event.target.value))}
              />
            </Field>
            <Field
              label="Routing throttle (ms)"
              description="Minimum time between decision model calls while a prompt changes; 3000–120000 ms."
            >
              <Input
                type="number"
                min={3000}
                max={120000}
                value={draft.throttleMs}
                onChange={(event) => update("throttleMs", Number(event.target.value))}
              />
            </Field>
          </div>
          <Field
            label="Extra decision instructions"
            description="Appended to the model instructions for every routing decision. Leave empty for defaults."
          >
            <Textarea
              className="min-h-28 font-mono text-[12px] leading-5"
              value={draft.projectInstructions}
              onChange={(event) => update("projectInstructions", event.target.value)}
            />
          </Field>
          <InfoCallout>
            Defaults: threshold {CONFIG_DEFAULTS.threshold}, debounce {CONFIG_DEFAULTS.debounceMs} ms,
            throttle {CONFIG_DEFAULTS.throttleMs} ms.
          </InfoCallout>
          </SettingsSection>
        </TabsContent>
      </Tabs>

      {confirm === null ? null : (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="presentation">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="project-router-confirm-title"
            className="w-full max-w-md rounded-xl border border-border bg-card p-4 shadow-lg"
          >
            <div className="space-y-1.5">
              <h3 id="project-router-confirm-title" className="text-sm font-semibold text-foreground">
                {confirm.title}
              </h3>
              <p className="text-xs leading-relaxed text-muted-foreground">{confirm.description}</p>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => setConfirm(null)}>
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                variant={confirm.destructive ? "destructive" : "default"}
                disabled={busy !== null}
                onClick={() => confirm.action()}
              >
                {busy !== null ? "Working…" : confirm.confirmLabel}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
