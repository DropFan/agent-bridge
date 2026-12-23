const DAY_MS = 24 * 60 * 60 * 1000

export const SNAPSHOT_MAX_COUNT = 10
export const SNAPSHOT_MAX_AGE_MS = 30 * DAY_MS
export const ACTIVITY_MAX_AGE_MS = 90 * DAY_MS

export interface RetainedSnapshot {
  id: string
  revision: number
  completedAt: string
}

export interface RetainedActivity {
  id: string
  startedAt: string
}

export function staleSnapshotIds(snapshots: readonly RetainedSnapshot[], now = Date.now()): string[] {
  const sorted = [...snapshots].sort((a, b) => b.revision - a.revision)
  const cutoff = now - SNAPSHOT_MAX_AGE_MS
  const keep = new Set(sorted
    .filter((snapshot, index) => index === 0 || (index < SNAPSHOT_MAX_COUNT && Date.parse(snapshot.completedAt) >= cutoff))
    .map((snapshot) => snapshot.id))
  return snapshots.filter((snapshot) => !keep.has(snapshot.id)).map((snapshot) => snapshot.id)
}

export function staleActivityIds(activities: readonly RetainedActivity[], now = Date.now()): string[] {
  const cutoff = now - ACTIVITY_MAX_AGE_MS
  return activities.filter((activity) => Date.parse(activity.startedAt) < cutoff).map((activity) => activity.id)
}
