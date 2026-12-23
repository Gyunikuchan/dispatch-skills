type Edges = ReadonlyMap<string, readonly string[]>;

/** The transitive prerequisites of each node, and each node where a cycle was entered; a prerequisite outside `edges` is skipped. */
export const prerequisiteGraph = (edges: Edges) => {
  const ancestors = new Map<string, ReadonlySet<string>>();
  const cycles: string[] = [];
  const visiting = new Set<string>();

  const visit = (id: string): ReadonlySet<string> => {
    const known = ancestors.get(id);

    if (known) {
      return known;
    }

    if (visiting.has(id)) {
      cycles.push(id);

      return new Set();
    }

    visiting.add(id);

    const direct = (edges.get(id) ?? []).filter((item) => edges.has(item));
    const all = new Set(direct.flatMap((item) => [item, ...visit(item)]));

    visiting.delete(id);
    ancestors.set(id, all);

    return all;
  };

  for (const id of edges.keys()) {
    visit(id);
  }

  return { ancestors, cycles };
};
