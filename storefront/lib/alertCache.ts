// Remembers the last Dashboard messages and badge counts, so they show at once while fresh ones are fetched.
// Kept in localStorage (this browser), and cleared on sign out.

const KEYS = { alerts: "adminAlerts:list", counts: "adminAlerts:counts" } as const;

export function loadAlertCache<T>(key: keyof typeof KEYS): T | null {
  try {
    const raw = localStorage.getItem(KEYS[key]);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function saveAlertCache(key: keyof typeof KEYS, value: unknown): void {
  try {
    localStorage.setItem(KEYS[key], JSON.stringify(value));
  } catch {
    /* storage full or unavailable: the messages just load as before */
  }
}

export function clearAlertCache(): void {
  try {
    Object.values(KEYS).forEach((k) => localStorage.removeItem(k));
  } catch {
    /* storage unavailable: nothing was saved */
  }
}
