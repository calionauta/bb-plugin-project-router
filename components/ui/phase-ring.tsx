import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

export type PhaseKind = "waiting" | "requesting";

/** Ring around a composer toggle: drains over the debounce wait, then spins while the request is in flight. */
export function PhaseRing({
  kind,
  startedAt,
  durationMs,
  className,
}: {
  kind: PhaseKind;
  startedAt: number;
  durationMs: number;
  className?: string;
}) {
  const ref = useRef<SVGCircleElement | null>(null);
  useEffect(() => {
    if (kind !== "waiting") return;
    const circle = ref.current;
    if (circle === null) return;
    let raf = 0;
    const tick = () => {
      const progress = Math.min(1, Math.max(0, (performance.now() - startedAt) / Math.max(1, durationMs)));
      circle.style.strokeDashoffset = String(progress * 100);
      if (progress < 1) raf = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(raf);
  }, [kind, startedAt, durationMs]);

  return (
    <svg
      viewBox="0 0 32 32"
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-0 size-full",
        kind === "requesting" && "animate-spin",
        className,
      )}
    >
      {kind === "requesting" ? (
        <circle cx="16" cy="16" r="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray="18 64" />
      ) : (
        <circle
          ref={ref}
          cx="16"
          cy="16"
          r="13"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          pathLength={100}
          strokeDasharray={100}
          strokeDashoffset={0}
          transform="rotate(-90 16 16)"
        />
      )}
    </svg>
  );
}
