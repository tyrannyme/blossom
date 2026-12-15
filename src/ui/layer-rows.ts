import { BLEND_MODES } from "../engine/blend";
import type { GroupBlend, GroupId, GroupInfo, LayerInfo } from "../engine/painting";

/** What a group can be set to, with Pass through first because it is the one that changes nothing. */
export const GROUP_BLEND_OPTIONS: readonly {
  readonly value: GroupBlend;
  readonly label: string;
}[] = [
  { value: "pass-through", label: "Pass through" },
  ...BLEND_MODES.map(({ id, label }) => ({ value: id, label })),
];

export type Row =
  | { readonly kind: "layer"; readonly layer: LayerInfo; readonly depth: number }
  | {
      readonly kind: "group";
      readonly group: GroupInfo;
      readonly depth: number;
      /** How many layers are inside, at any depth. */
      readonly count: number;
    };

/** Top of the list first, as the layers stack up on the painting. */
export function buildRows(
  layers: readonly LayerInfo[],
  groups: readonly GroupInfo[],
  root: readonly number[],
): Row[] {
  const layerById = new Map(layers.map((layer) => [layer.id, layer]));
  const groupById = new Map(groups.map((group) => [group.id, group]));
  const countIn = (group: GroupInfo): number =>
    group.children.reduce((sum, child) => {
      const inner = groupById.get(child);
      return sum + (inner === undefined ? 1 : countIn(inner));
    }, 0);
  const rows: Row[] = [];
  const visit = (ids: readonly number[], depth: number) => {
    for (const id of [...ids].reverse()) {
      const layer = layerById.get(id);
      if (layer !== undefined) {
        rows.push({ kind: "layer", layer, depth });
        continue;
      }
      const group = groupById.get(id);
      if (group === undefined) continue;
      rows.push({ kind: "group", group, depth, count: countIn(group) });
      if (!group.collapsed) visit(group.children, depth + 1);
    }
  };
  visit(root, 0);
  return rows;
}

export interface Placement {
  readonly parent: GroupId | null;
  readonly index: number;
}

const rowId = (row: Row) => (row.kind === "layer" ? row.layer.id : row.group.id);
const rowParent = (row: Row) => (row.kind === "layer" ? row.layer.parent : row.group.parent);

export function childrenOf(
  parent: GroupId | null,
  groups: readonly GroupInfo[],
  root: readonly number[],
): readonly number[] {
  if (parent === null) return root;
  return groups.find(({ id }) => id === parent)?.children ?? [];
}

/** Where things land when dropped in the gap above row `gap`, with `depth` picking the level. */
export function placementAtGap(
  rows: readonly Row[],
  gap: number,
  depth: number,
  moving: readonly number[],
  groups: readonly GroupInfo[],
  root: readonly number[],
): Placement | null {
  const above = rows[gap - 1];
  const below = rows[gap];
  const place = (parent: GroupId | null, belowId: number | null): Placement | null => {
    if (!canHold(parent, moving, groups)) return null;
    const siblings = childrenOf(parent, groups, root);
    const others = siblings.filter((id) => !moving.includes(id));
    if (belowId === null) return { parent, index: others.length };
    const at = siblings.indexOf(belowId);
    return { parent, index: others.filter((id) => siblings.indexOf(id) < at).length };
  };
  if (above === undefined) return place(null, null);
  if (above.kind === "group" && !above.group.collapsed) return place(above.group.id, null);
  const target = Math.max(below?.depth ?? 0, Math.min(above.depth, depth));
  let id = rowId(above);
  let parent = rowParent(above);
  // Walks out of groups to the chosen level, ending up just below the group that was left.
  for (let level = above.depth; level > target && parent !== null; level -= 1) {
    const group = groups.find((candidate) => candidate.id === parent);
    if (group === undefined) break;
    id = group.id;
    parent = group.parent;
  }
  return place(parent, id);
}

/** Dropped onto a group's row, things go in at the top of it. */
export function placementInside(
  group: GroupId,
  moving: readonly number[],
  groups: readonly GroupInfo[],
  root: readonly number[],
): Placement | null {
  if (!canHold(group, moving, groups)) return null;
  const others = childrenOf(group, groups, root).filter((id) => !moving.includes(id));
  return { parent: group, index: others.length };
}

/** A group cannot be moved inside itself. */
function canHold(
  parent: GroupId | null,
  moving: readonly number[],
  groups: readonly GroupInfo[],
): boolean {
  for (let current = parent; current !== null;) {
    if (moving.includes(current)) return false;
    current = groups.find(({ id }) => id === current)?.parent ?? null;
  }
  return true;
}
