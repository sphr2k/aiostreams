const maxProfiles = 16;
const retryDelay = 15_000;

export function createWatchedCache({ ttl, maxAge, now = Date.now, report = () => {} }) {
  const entries = new Map();

  function get(profile, load) {
    // Zero retains the synchronous mode for diagnostics and contract tests.
    if (ttl === 0) return load();
    let entry = entries.get(profile);
    if (!entry) {
      if (entries.size >= maxProfiles) {
        const idle = [...entries].find(([, candidate]) => !candidate.pending);
        if (!idle) return load();
        entries.delete(idle[0]);
      }
      entry = {};
    }
    entries.delete(profile);
    entries.set(profile, entry);

    const age = entry.completedAt === undefined ? Infinity : now() - entry.completedAt;
    if (age < ttl) return Promise.resolve(entry.value);
    const stale = age < maxAge;
    if (!entry.pending && (!stale || now() >= (entry.retryAt ?? 0))) {
      const started = now();
      entry.pending = Promise.resolve().then(load).then(value => {
        if (value.watched.dropped !== undefined) {
          entry.value = value;
          entry.completedAt = now();
          entry.retryAt = undefined;
          report({ outcome: 'refreshed', durationMs: now() - started, snapshotAgeMs: 0 });
          return value;
        }
        // Keep the last complete view during a dropped-list outage.
        entry.retryAt = now() + retryDelay;
        report({ outcome: 'partial', durationMs: now() - started, snapshotAgeMs: Number.isFinite(age) ? age : null });
        return stale ? entry.value : value;
      }, error => {
        entry.retryAt = now() + retryDelay;
        if ([401, 403].includes(error.status)) {
          entry.value = undefined;
          entry.completedAt = undefined;
        }
        report({ outcome: 'failed', durationMs: now() - started, snapshotAgeMs: Number.isFinite(age) ? age : null });
        throw error;
      }).finally(() => { entry.pending = undefined; });
    }
    if (!stale) return entry.pending;
    entry.pending?.catch(() => {});
    return Promise.resolve(entry.value);
  }

  return { get, invalidate: profile => entries.delete(profile) };
}
