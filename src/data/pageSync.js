const PAGE_SYNC_GROUPS_KEY = "classboard_page_sync_groups";

// A "location" is one tab's slot: { period, paneId }. A group is an array of
// locations that all share the exact same page (tab) — same id, same
// content — kept in sync as it's edited from any of them. Unlike the older
// whole-pane sync, membership is per individual tab, so a pane can freely
// mix tabs that are shared across periods with tabs that are local-only.
export function loadPageSyncGroups() {
  try {
    const s = localStorage.getItem(PAGE_SYNC_GROUPS_KEY);
    if (s) {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed) && parsed.every(g => Array.isArray(g))) {
        // Every period's starting blank page used to share one id
        // ("fallback-text"/"fallback-notes"), so syncing it linked to — and
        // overwrote — the other periods' own first pages instead of adding a
        // tab. Such groups can't be told apart from that, so they're dropped
        // (each period keeps its page as is).
        return parsed.filter(g => !g.some(m => String(m?.pageId).startsWith("fallback-")));
      }
    }
  } catch {
    // Unreadable — no sync groups.
  }
  return [];
}

export function savePageSyncGroups(groups) {
  localStorage.setItem(PAGE_SYNC_GROUPS_KEY, JSON.stringify(groups));
}

const sameLoc = (a, b) => a.period === b.period && a.paneId === b.paneId;

/** Other locations sharing a sync group with this tab, or [] if it's unsynced. */
export function getPageSyncMates(groups, period, paneId, pageId) {
  const here = { period, paneId };
  const group = groups.find(g => g.some(m => m.pageId === pageId && sameLoc(m, here)));
  return group ? group.filter(m => !sameLoc(m, here)) : [];
}

/**
 * Returns a new groups array where the tab `here` ({ period, paneId, pageId })
 * is synced with exactly `mates` ([{ period, paneId }] — each period's copy
 * can sit in a different pane). This tab's old group, and any of the mates'
 * copies of it, are pulled out first — only this tab: other tabs in the same
 * panes keep their own syncing — then the new group is added (if it has 2+
 * members).
 */
export function setPageSyncGroup(groups, here, mates) {
  const { period, pageId } = here;
  const others = mates.filter(m => m.period !== period);
  const periods = new Set([period, ...others.map(m => m.period)]);
  const cleaned = groups
    .map(g => g.filter(m => !(m.pageId === pageId && periods.has(m.period))))
    .filter(g => g.length > 1);
  const newGroup = [here, ...others.map(m => ({ period: m.period, paneId: m.paneId, pageId }))];
  return newGroup.length > 1 ? [...cleaned, newGroup] : cleaned;
}

/** Drop one location from whichever group contains it (e.g. its tab was closed). */
export function removePageSyncLocation(groups, period, paneId, pageId) {
  const here = { period, paneId };
  return groups
    .map(g => g.some(m => m.pageId === pageId && sameLoc(m, here))
      ? g.filter(m => !(m.pageId === pageId && sameLoc(m, here)))
      : g)
    .filter(g => g.length > 1);
}
