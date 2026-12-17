import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatHomePathForDisplay(pathValue: string): string {
  const homePrefix =
    pathValue.match(/^\/Users\/[^/]+(?=\/|$)/)?.[0] ??
    pathValue.match(/^\/home\/[^/]+(?=\/|$)/)?.[0] ??
    pathValue.match(/^\/root(?=\/|$)/)?.[0] ??
    pathValue.match(/^[A-Za-z]:[\\/]Users[\\/][^\\/]+(?=[\\/]|$)/i)?.[0];
  return homePrefix === undefined
    ? pathValue
    : `~${pathValue.slice(homePrefix.length)}`;
}

/** Wait before the next decision call: typing debounce, but never sooner than the throttle window after the last call. */
export function routeDelayMs(args: {
  now: number;
  lastStartedAt: number;
  throttleMs: number;
  debounceMs: number;
}): number {
  if (args.lastStartedAt === 0) return args.debounceMs;
  const sinceLast = args.lastStartedAt + args.throttleMs - args.now;
  return Math.max(0, args.debounceMs, sinceLast);
}
