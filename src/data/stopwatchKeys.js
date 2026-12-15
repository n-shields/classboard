// The stopwatch's two shortcut keys, set from its settings panel: one runs
// it forward, the other backward (each pauses it if it's already running
// that way). classboard_-prefixed, so Export/Import carries them.
export const STOPWATCH_KEYS_KEY = "classboard_stopwatch_keys";
export const DEFAULT_STOPWATCH_KEYS = { forward: "PageUp", backward: "PageDown" };

export function loadStopwatchKeys() {
  try {
    const s = JSON.parse(localStorage.getItem(STOPWATCH_KEYS_KEY) || "null");
    if (s) return { ...DEFAULT_STOPWATCH_KEYS, ...s };
  } catch {
    // Unreadable — fall back to the defaults.
  }
  return { ...DEFAULT_STOPWATCH_KEYS };
}

export function saveStopwatchKeys(keys) {
  try { localStorage.setItem(STOPWATCH_KEYS_KEY, JSON.stringify(keys)); } catch { /* storage full/blocked */ }
}

/** A keydown's key as stored here (and by the sound hotkeys): lowercased
 *  for a plain character, as-is (e.g. "PageUp") for anything longer. */
export function keyOf(e) {
  return e.key.length === 1 ? e.key.toLowerCase() : e.key;
}

export function keyLabel(key) {
  if (!key) return "—";
  if (key === " ") return "Space";
  return key.length === 1 ? key.toUpperCase() : key;
}
