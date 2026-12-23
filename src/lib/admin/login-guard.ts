// Sign-in hardening: a safe post-sign-in path, and a per-network plus global
// attempt limit that fails closed. Pure functions with an injected store so
// scripts/validate-login-guard.mjs can run them without a Worker.
// OWASP Unvalidated Redirects and Forwards: accept only a same-origin relative path.

export const DEFAULT_NEXT = '/admin';
export const WINDOW_SECONDS = 15 * 60;
export const MAX_PER_NETWORK = 5;
export const MAX_GLOBAL = 30;

// Control characters (tab, CR, LF ...) are stripped by browsers, so "/\t/evil.example"
// would become "//evil.example"; reject them outright.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export function safeNext(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_NEXT;
  const value = raw;
  if (value.length === 0 || value.length > 2048) return DEFAULT_NEXT;
  if (CONTROL.test(value)) return DEFAULT_NEXT;
  if (value.includes('\\')) return DEFAULT_NEXT;
  if (value[0] !== '/') return DEFAULT_NEXT;
  if (value[1] === '/') return DEFAULT_NEXT;
  try {
    const base = 'https://courtscope.invalid';
    const parsed = new URL(value, base);
    if (parsed.origin !== base) return DEFAULT_NEXT;
  } catch {
    return DEFAULT_NEXT;
  }
  return value;
}

export type CounterStore = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
};

export type GuardResult =
  | { ok: true; release: (success: boolean) => Promise<void> }
  | { ok: false; reason: 'locked' | 'unavailable' };

type Counter = { count: number; start: number };

function parse(raw: string | null, now: number): Counter {
  if (!raw) return { count: 0, start: now };
  try {
    const data = JSON.parse(raw);
    if (Number.isInteger(data.count) && Number.isFinite(data.start) && data.count >= 0) {
      if (now - data.start >= WINDOW_SECONDS * 1000) return { count: 0, start: now };
      return { count: data.count, start: data.start };
    }
  } catch {
    // fall through: an unreadable counter is treated as unknown, below
  }
  throw new Error('Unreadable attempt counter.');
}

async function networkKey(address: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`login:${address}`));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `login-attempts:net:${hex.slice(0, 32)}`;
}

const GLOBAL_KEY = 'login-attempts:global';

async function write(store: CounterStore, key: string, counter: Counter, now: number) {
  const remaining = Math.ceil((counter.start + WINDOW_SECONDS * 1000 - now) / 1000);
  // KV rejects an expirationTtl under 60 seconds.
  await store.put(key, JSON.stringify(counter), { expirationTtl: Math.max(60, remaining) });
}

/**
 * Reserve one sign-in attempt before the password is checked. A caller over the
 * per-network limit or the global limit is refused without a password check.
 * Any store failure (no store, read error, write error, unreadable counter) is
 * 'unavailable': the caller is refused, never let through.
 */
export async function reserveAttempt(
  store: CounterStore | undefined | null,
  address: string | null | undefined,
  now: number = Date.now(),
): Promise<GuardResult> {
  if (!store) return { ok: false, reason: 'unavailable' };
  try {
    const netKey = await networkKey(address && address.trim() ? address.trim() : 'unknown');
    const [netRaw, globalRaw] = await Promise.all([store.get(netKey), store.get(GLOBAL_KEY)]);
    const net = parse(netRaw, now);
    const global = parse(globalRaw, now);
    if (net.count >= MAX_PER_NETWORK || global.count >= MAX_GLOBAL) return { ok: false, reason: 'locked' };
    net.count += 1;
    global.count += 1;
    await write(store, netKey, net, now);
    await write(store, GLOBAL_KEY, global, now);
    return {
      ok: true,
      release: async (success: boolean) => {
        if (!success) return;
        // A correct password clears this network's count and gives back its global count.
        try {
          await store.delete(netKey);
          global.count = Math.max(0, global.count - 1);
          await write(store, GLOBAL_KEY, global, now);
        } catch {
          // The sign-in already succeeded; a failed cleanup only leaves the counter higher.
        }
      },
    };
  } catch {
    return { ok: false, reason: 'unavailable' };
  }
}
