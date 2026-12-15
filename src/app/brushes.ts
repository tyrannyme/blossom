import {
  builtInBrush,
  BRUSH_LIBRARY,
  cleanBrushName,
  normalizeProfile,
  type BrushProfile,
} from "../engine/brush-profile";
import type { BrushId, Tool } from "../engine/brush";

export interface CustomBrush {
  readonly id: string;
  readonly name: string;
  readonly profile: BrushProfile;
}

export interface ResolvedBrush {
  readonly id: BrushId;
  readonly name: string;
  readonly profile: BrushProfile;
  readonly builtIn: boolean;
}

/** Never `crypto.randomUUID`, which plain LAN HTTP does not have. */
export function newBrushId(): string {
  return `my-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Reads what was stored, leaving out anything that cannot be painted with. */
export function readCollection(raw: string | null): CustomBrush[] {
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const brushes: CustomBrush[] = [];
  const seen = new Set<string>();
  for (const entry of parsed as unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, name, profile } = entry as Record<string, unknown>;
    if (typeof id !== "string" || seen.has(id) || builtInBrush(id) !== undefined) continue;
    if (typeof profile !== "object" || profile === null) continue;
    seen.add(id);
    brushes.push({ id, name: cleanBrushName(name), profile: normalizeProfile(profile) });
  }
  return brushes;
}

/** The brush with this id, or Ink if it has since been deleted. */
export function resolveBrush(custom: readonly CustomBrush[], id: BrushId): ResolvedBrush {
  const mine = custom.find((brush) => brush.id === id);
  if (mine !== undefined) return { ...mine, builtIn: false };
  const shipped = builtInBrush(id) ?? (BRUSH_LIBRARY[0] as (typeof BRUSH_LIBRARY)[number]);
  return { id: shipped.id, name: shipped.label, profile: shipped.profile, builtIn: true };
}

/** "Ink copy", then "Ink copy 2". */
export function uniqueBrushName(wanted: string, custom: readonly CustomBrush[]): string {
  const taken = new Set([
    ...custom.map(({ name }) => name),
    ...BRUSH_LIBRARY.map(({ label }) => label),
  ]);
  const base = cleanBrushName(wanted);
  if (!taken.has(base)) return base;
  for (let number = 2; ; number += 1) {
    const candidate = `${base.slice(0, 34)} ${number}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** What survives a reload of the brushes and sizes in use. */
export interface BrushPreferences {
  readonly brush: BrushId;
  readonly eraserBrush: BrushId;
  readonly sizes: Readonly<Record<Tool, number>>;
}

export const SIZE_LIMIT = 500;

export function readPreferences(raw: string | null, fallback: BrushPreferences): BrushPreferences {
  if (raw === null) return fallback;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (typeof parsed !== "object" || parsed === null) return fallback;
  const { brush, eraserBrush, sizes } = parsed as Record<string, unknown>;
  const given = (typeof sizes === "object" && sizes !== null ? sizes : {}) as Record<
    string,
    unknown
  >;
  const size = (tool: Tool) => {
    const value = given[tool];
    return typeof value === "number" && Number.isFinite(value)
      ? Math.min(SIZE_LIMIT, Math.max(1, Math.round(value)))
      : fallback.sizes[tool];
  };
  return {
    brush: typeof brush === "string" ? brush : fallback.brush,
    eraserBrush: typeof eraserBrush === "string" ? eraserBrush : fallback.eraserBrush,
    sizes: { paint: size("paint"), erase: size("erase"), smudge: size("smudge") },
  };
}
