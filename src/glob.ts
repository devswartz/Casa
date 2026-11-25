const cache = new Map<string, RegExp>();

/** Compile an entity-id glob (`lock.*`, `sensor.*_cpu_usage`) to a regex. */
export function globToRegExp(pattern: string): RegExp {
  const hit = cache.get(pattern);
  if (hit) return hit;
  const body = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  const re = new RegExp(`^${body}$`);
  cache.set(pattern, re);
  return re;
}

export function matchesAny(value: string, patterns: readonly string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) return false;
  for (const p of patterns) if (globToRegExp(p).test(value)) return true;
  return false;
}
