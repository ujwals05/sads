/**
 * Graph algorithms over adjacency lists. All are linear in nodes + edges
 * (no all-pairs comparisons) and iterative (no recursion-depth limits).
 */

export type Adjacency = ReadonlyMap<string, readonly string[]>;

/**
 * Tarjan's strongly connected components. Returns only components that
 * contain a cycle (size > 1, or a self-loop).
 */
export function cyclicComponents(nodes: Iterable<string>, adjacency: Adjacency): string[][] {
  const index = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let counter = 0;

  for (const start of nodes) {
    if (index.has(start)) {
      continue;
    }
    // Explicit DFS stack of [node, next-neighbour-position].
    const work: Array<[string, number]> = [[start, 0]];
    index.set(start, counter);
    lowlink.set(start, counter);
    counter++;
    stack.push(start);
    onStack.add(start);

    while (work.length > 0) {
      const frame = work[work.length - 1];
      const [node, position] = frame;
      const neighbours = adjacency.get(node) ?? [];
      if (position < neighbours.length) {
        frame[1]++;
        const next = neighbours[position];
        if (!index.has(next)) {
          index.set(next, counter);
          lowlink.set(next, counter);
          counter++;
          stack.push(next);
          onStack.add(next);
          work.push([next, 0]);
        } else if (onStack.has(next)) {
          lowlink.set(node, Math.min(lowlink.get(node)!, index.get(next)!));
        }
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1][0];
        lowlink.set(parent, Math.min(lowlink.get(parent)!, lowlink.get(node)!));
      }
      if (lowlink.get(node) === index.get(node)) {
        const component: string[] = [];
        let member: string;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          component.push(member);
        } while (member !== node);
        const selfLoop = component.length === 1 && (adjacency.get(node) ?? []).includes(node);
        if (component.length > 1 || selfLoop) {
          components.push(component.sort());
        }
      }
    }
  }
  return components;
}

/**
 * One concrete cycle inside a strongly connected component: BFS from the
 * smallest node back to itself, restricted to the component. Deterministic.
 */
export function representativeCycle(component: readonly string[], adjacency: Adjacency): string[] {
  const members = new Set(component);
  const start = component[0];
  const previous = new Map<string, string>();
  const queue: string[] = [start];
  const visited = new Set<string>([start]);
  for (let head = 0; head < queue.length; head++) {
    const node = queue[head];
    for (const next of [...(adjacency.get(node) ?? [])].sort()) {
      if (!members.has(next)) {
        continue;
      }
      if (next === start) {
        const cycle = [node];
        let cursor = node;
        while (cursor !== start) {
          cursor = previous.get(cursor)!;
          cycle.push(cursor);
        }
        return cycle.reverse();
      }
      if (!visited.has(next)) {
        visited.add(next);
        previous.set(next, node);
        queue.push(next);
      }
    }
  }
  return [start];
}

/** Nodes reachable from `start` (excluding it), bounded by `limit`. */
export function reachable(start: string, adjacency: Adjacency, limit: number): Set<string> {
  const seen = new Set<string>();
  const queue = [start];
  for (let head = 0; head < queue.length && seen.size < limit; head++) {
    for (const next of adjacency.get(queue[head]) ?? []) {
      if (next !== start && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
        if (seen.size >= limit) {
          break;
        }
      }
    }
  }
  return seen;
}
