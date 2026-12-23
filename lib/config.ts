// Shared config defaults and types for Project Router's tabbed settings UI.
// Kept pure so server and frontend import the same values.
export type ProjectRouterConfig = {
  baseUrl: string;
  model: string;
  threshold: number;
  debounceMs: number;
  throttleMs: number;
  autoPick: boolean;
  routeSelectedProject: boolean;
  includePersonal: boolean;
  suggestLocalRepos: boolean;
  projectInstructions: string;
};

export type ConfigKey = keyof ProjectRouterConfig;

export const CONFIG_DEFAULTS: ProjectRouterConfig = {
  baseUrl: "https://api.typesafe.ai/v1",
  model: "jev-latest",
  threshold: 0.8,
  debounceMs: 3000,
  throttleMs: 15000,
  autoPick: false,
  routeSelectedProject: true,
  includePersonal: true,
  suggestLocalRepos: true,
  projectInstructions: "",
};

export const CONFIG_KEYS = Object.keys(CONFIG_DEFAULTS) as ConfigKey[];

export function configWithDefaults(raw: Partial<ProjectRouterConfig> | null | undefined): ProjectRouterConfig {
  const out = { ...CONFIG_DEFAULTS };
  if (!raw || typeof raw !== "object") return out;
  for (const key of CONFIG_KEYS) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue;
    if (typeof CONFIG_DEFAULTS[key] === "boolean") {
      if (typeof value === "boolean") (out as unknown as Record<string, unknown>)[key] = value;
    } else if (typeof CONFIG_DEFAULTS[key] === "number") {
      const number = Number(value);
      if (Number.isFinite(number)) (out as unknown as Record<string, unknown>)[key] = number;
    } else if (typeof value === "string") {
      (out as unknown as Record<string, unknown>)[key] = value;
    }
  }
  return out;
}
