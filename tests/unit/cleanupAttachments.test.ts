import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanupOrphanedFormAttachments, getFormAttachmentStats } from '@/utils/cleanupFiles'

// This tool deletes files. The rule under test: an attachment any form still
// mentions is never deleted, and if a form can't be read, nothing is.
const mocks = vi.hoisted(() => ({
  query: vi.fn(), remove: vi.fn(), removeBlob: vi.fn(), load: vi.fn(),
}))
vi.mock('@/backend/BackendService', () => ({
  backendService: {
    query: { get: mocks.query },
    documents: { delete: mocks.remove },
    storage: { delete: mocks.removeBlob },
  },
}))
vi.mock('@/services/fileAccess', () => ({ FileAccessService: { loadFileContent: mocks.load } }))
vi.mock('@/services/fileKeyCache', () => ({ getOrDecryptFileKey: vi.fn() }))

const ME = 'me'
const attachment = (id: string) => ({ id, owner: ME, name: `${id}.png`, fileType: 'attachment', storagePath: `files/me/${id}`, encryptedKeys: {} })
const form = (id: string, owner = ME) => ({ id, owner, name: `${id}.form`, encryptedKeys: {} })

let owned: any[]
let shared: any[]
let contents: Record<string, unknown>

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  shared = []
  mocks.query.mockImplementation(async (_: string, [where]: any[]) => (where.field === 'owner' ? owned : shared))
  mocks.load.mockImplementation(async (file: any) => {
    if (!(file.id in contents)) throw new Error('cannot decrypt')
    return new TextEncoder().encode(JSON.stringify(contents[file.id]))
  })
})

describe('attachment clean-up', () => {
  it('deletes only attachments no form mentions, wherever the form keeps them', async () => {
    owned = [form('f1'), attachment('in-field'), attachment('in-text'), attachment('in-shared'), attachment('loose')]
    shared = [form('theirs', 'someone')]
    contents = {
      f1: { data: { photo: ['in-field'] }, imageAttachments: [{ fileId: 'in-text' }] },
      theirs: { attachments: { 'in-shared': {} } },
    }
    const result = await cleanupOrphanedFormAttachments(ME, 'key', false)
    expect(result.deleted).toEqual(['loose'])
    expect(mocks.remove.mock.calls).toEqual([['files', 'loose']])
    expect(mocks.removeBlob.mock.calls).toEqual([['files/me/loose']])
  })

  it('only reports on a dry run, which is the default', async () => {
    owned = [form('f1'), attachment('loose')]
    contents = { f1: {} }
    expect((await cleanupOrphanedFormAttachments(ME, 'key')).orphaned).toEqual(['loose'])
    expect(await getFormAttachmentStats(ME, 'key')).toEqual({
      totalAttachments: 1, referencedAttachments: 0, orphanedAttachments: 1, totalForms: 1,
    })
    expect(mocks.remove).not.toHaveBeenCalled()
  })

  it('deletes nothing when a form cannot be read', async () => {
    owned = [form('f1'), form('unreadable'), attachment('loose')]
    contents = { f1: {} }
    await expect(cleanupOrphanedFormAttachments(ME, 'key', false)).rejects.toThrow('Nothing was deleted')
    expect(mocks.remove).not.toHaveBeenCalled()
  })
})
