// Custom picker: search the live inject list, and pin models the host
// already has in memory so the user can pick them without scrolling.

export function filterCustomModels<T extends { id: string; label: string; provider?: string }>(
  options: readonly T[],
  query: string,
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...options];
  return options.filter(
    (option) =>
      option.label.toLowerCase().includes(needle) ||
      option.id.toLowerCase().includes(needle) ||
      (option.provider?.toLowerCase().includes(needle) ?? false),
  );
}

export function partitionCustomModels<T extends { id: string; loaded?: boolean }>(
  options: readonly T[],
) {
  const pinned: T[] = [];
  const rest: T[] = [];
  for (const option of options) {
    if (option.loaded) pinned.push(option);
    else rest.push(option);
  }
  return { pinned, rest };
}

/** The newest Claude model in each family, preserving catalog order. Older
 * versions stay in the catalog for existing bots but are not offered in the
 * picker's Claude-only view. */
export function latestClaudeModels<T extends { id: string }>(options: readonly T[]): T[] {
  const best = new Map<string, { option: T; version: number[] }>();
  const familyOf = (id: string) => {
    const match = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/i.exec(id);
    return match ? { family: match[1]!.toLowerCase(), version: match[2]!.split("-").map(Number) } : null;
  };
  const newer = (left: number[], right: number[]) => {
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const difference = (left[index] ?? 0) - (right[index] ?? 0);
      if (difference !== 0) return difference > 0;
    }
    return false;
  };
  for (const option of options) {
    const parsed = familyOf(option.id);
    if (!parsed) continue;
    const current = best.get(parsed.family);
    if (!current || newer(parsed.version, current.version)) best.set(parsed.family, { option, version: parsed.version });
  }
  const kept = new Set([...best.values()].map((entry) => entry.option));
  return options.filter((option) => kept.has(option));
}

/** Keep the active and default choices visible, then fill the compact list
 * from catalog order. Catalog order is provider-owned and already reflects
 * its preferred/current models. */
export function suggestedModels<T extends { id: string }>(
  options: readonly T[],
  defaultId: string,
  currentId: string | undefined,
  limit = 5,
): T[] {
  const picked: T[] = [];
  const seen = new Set<string>();
  const add = (option: T | undefined) => {
    if (!option || seen.has(option.id) || picked.length >= limit) return;
    seen.add(option.id);
    picked.push(option);
  };
  add(currentId ? options.find((option) => option.id === currentId) : undefined);
  add(options.find((option) => option.id === defaultId));
  for (const option of options) add(option);
  return picked;
}
