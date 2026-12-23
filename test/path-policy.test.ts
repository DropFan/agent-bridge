import { mkdtemp, mkdir, open, rename, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { assertSafeRegularFile, isForbiddenPath, readSafeRegularFile } from '../src/security/path-policy.js'

describe('path policy', () => {
  it('拒绝已知秘密和数据库文件名', () => {
    expect(isForbiddenPath('/tmp/.env')).toBe(true)
    expect(isForbiddenPath('/tmp/auth.json')).toBe(true)
    expect(isForbiddenPath('/tmp/session.sqlite')).toBe(true)
  })

  it('拒绝逃出根目录的 symlink', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'agent-bridge-path-'))
    const root = path.join(base, 'root')
    const outside = path.join(base, 'outside.md')
    await mkdir(root)
    await writeFile(outside, 'private')
    await symlink(outside, path.join(root, 'escape.md'))
    await expect(assertSafeRegularFile(root, path.join(root, 'escape.md'), 1024)).rejects.toThrow('path-escape')
  })

  it('通过同一打开句柄读取并返回稳定内容', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'agent-bridge-read-'))
    const file = path.join(root, 'safe.md')
    await writeFile(file, 'safe content')
    await expect(readSafeRegularFile(root, file, 1024)).resolves.toMatchObject({
      bytes: 12,
      executable: false,
      content: Buffer.from('safe content'),
    })
    await expect(readSafeRegularFile(root, file, 4)).rejects.toThrow('file-too-large')
  })

  it('读取期间文件路径被替换时拒绝返回混合内容', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'agent-bridge-race-'))
    const file = path.join(root, 'safe.md')
    const replacement = path.join(root, 'replacement.md')
    await writeFile(file, 'original')
    await writeFile(replacement, 'replacement')

    const probe = await open(file, 'r')
    const prototype = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => Promise<unknown> }
    const originalRead = prototype.read
    await probe.close()
    let replaced = false
    const spy = vi.spyOn(prototype, 'read').mockImplementation((async function (this: unknown, ...args: unknown[]) {
      if (!replaced) {
        replaced = true
        await rename(replacement, file)
      }
      return originalRead.apply(this, args)
    }) as typeof prototype.read)
    try {
      await expect(readSafeRegularFile(root, file, 1024)).rejects.toThrow('file-changed-during-read')
      expect(replaced).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })
})
