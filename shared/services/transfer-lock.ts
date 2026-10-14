const held = new Set<string>();
const queues = new Map<string, Promise<unknown>>();

/** Web Locks coordinate extension windows; native runtimes share the module fallback. */
export async function withTransferLock<T>(name: string, action: () => Promise<T>, wait = false): Promise<T> {
  const locks = globalThis.navigator?.locks;
  if (locks) {
    return locks.request(name, { ifAvailable: !wait }, async (lock) => {
      if (!lock) throw new Error('This transfer is already being confirmed');
      return action();
    });
  }
  if (wait) {
    const previous = queues.get(name) || Promise.resolve();
    const next = previous.catch(() => {}).then(action);
    queues.set(name, next);
    try {
      return await next;
    } finally {
      if (queues.get(name) === next) queues.delete(name);
    }
  }
  if (held.has(name)) throw new Error('This transfer is already being confirmed');
  held.add(name);
  try {
    return await action();
  } finally {
    held.delete(name);
  }
}
