import { describe, expect, it, vi } from 'vitest'
import { staleActivityIds, staleSnapshotIds, type RetainedActivity, type RetainedSnapshot } from '../src/storage/retention.js'
import { MemoryBridgeRepository } from '../src/storage/domain.js'
import type { ActivityRecord } from '../src/shared/contracts.js'

const day = 24 * 60 * 60 * 1000
const now = Date.parse('2026-12-23T00:00:00.000Z')
const at = (offset: number): string => new Date(now + offset).toISOString()

function snapshot(index: number, completedAt: string): RetainedSnapshot {
  return { id: `s${index}`, revision: index, completedAt }
}

describe('storage retention', () => {
  it('keeps the newest ten snapshots', () => {
    const snapshots = Array.from({ length: 12 }, (_, index) => snapshot(index + 1, at(-index * day)))
    expect(staleSnapshotIds(snapshots, now)).toEqual(['s1', 's2'])
  })

  it('drops expired snapshots but retains the latest snapshot', () => {
    const snapshots = [
      snapshot(1, at(-40 * day)),
      snapshot(2, at(-31 * day)),
      snapshot(3, at(-29 * day)),
      snapshot(4, at(-31 * day)),
      snapshot(5, at(0)),
    ]
    expect(staleSnapshotIds(snapshots, now)).toEqual(['s1', 's2', 's4'])
    expect(staleSnapshotIds([snapshot(1, at(-60 * day))], now)).toEqual([])
  })

  it('drops activities older than ninety days', () => {
    const activities: RetainedActivity[] = [
      { id: 'old', startedAt: at(-91 * day) },
      { id: 'edge', startedAt: at(-90 * day) },
      { id: 'recent', startedAt: at(-day) },
    ]
    expect(staleActivityIds(activities, now)).toEqual(['old'])
  })

  it('applies activity retention in the memory repository', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(now)
      const repository = new MemoryBridgeRepository()
      const old = activity('old', at(-91 * day))
      const recent = activity('recent', at(0))
      await repository.saveActivity(old)
      await repository.saveActivity(recent)
      expect(repository.listActivities(10).map((item) => item.id)).toEqual(['recent'])
    } finally {
      vi.useRealTimers()
    }
  })
})

function activity(id: string, startedAt: string): ActivityRecord {
  return { id, type: 'scan', state: 'success', startedAt, summary: id }
}
