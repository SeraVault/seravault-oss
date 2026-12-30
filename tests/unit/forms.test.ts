import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as formFiles from '@/utils/formFiles'
import type { SecureFormData } from '@/utils/formFiles'
import {
  bytesToHex, decryptFileContent, encryptForMultipleRecipients, generateKeyPair, hexToBytes,
} from '@/crypto/quantumSafeCrypto'

// Only the network is faked: the encryption is the real thing, so these tests
// check that what gets stored can be read back by its owner and nobody else.
const uploads = new Map<string, Uint8Array>()
const mocks = vi.hoisted(() => ({
  getUserProfile: vi.fn(),
  createFileWithSharing: vi.fn(),
  updateFile: vi.fn(),
  uploadOrQueue: vi.fn(),
  getFile: vi.fn(),
  setUserFileName: vi.fn(),
}))
vi.mock('@/database', () => ({ getUserProfile: mocks.getUserProfile }))
vi.mock('@/files', () => ({ createFileWithSharing: mocks.createFileWithSharing, updateFile: mocks.updateFile }))
vi.mock('@/backend/BackendService', () => ({ backendService: { files: { get: mocks.getFile } } }))
vi.mock('@/services/offlineUploadManager', () => ({ offlineUploadManager: { uploadOrQueue: mocks.uploadOrQueue } }))
vi.mock('@/services/userNamesManagement', () => ({ setUserFileName: mocks.setUserFileName }))
vi.mock('@/services/metadataCache', () => ({ metadataCache: { invalidate: vi.fn() } }))
vi.mock('@/services/FileCacheService', () => ({ fileCacheService: { invalidate: vi.fn() } }))
vi.mock('@/services/offlineFileCache', () => ({ offlineFileCache: { cacheFile: vi.fn(), removeCachedFile: vi.fn() } }))

const USER = 'test-user-123'

describe('Form files', () => {
  const mockFormData: SecureFormData = {
    metadata: {
      id: 'form-123',
      name: 'Test Form',
      description: 'A test form for validation',
      created: '2024-01-01T00:00:00.000Z',
      modified: '2024-01-01T00:00:00.000Z',
    },
    schema: {
      fields: [
        {
          id: 'name',
          type: 'text',
          label: 'Full Name',
          placeholder: 'Enter your full name',
          required: true,
          sensitive: false,
        },
        {
          id: 'email',
          type: 'email',
          label: 'Email Address',
          placeholder: 'Enter your email',
          required: true,
          sensitive: false,
        },
        {
          id: 'notes',
          type: 'textarea',
          label: 'Additional Notes',
          placeholder: 'Any additional information',
          required: false,
          sensitive: false,
        }
      ]
    },
    template: {
      name: 'Personal Information',
      description: 'Basic personal information form',
      category: 'personal',
      titleField: 'name',
      fields: []
    },
    data: {
      name: 'John Doe',
      email: 'john.doe@example.com',
      notes: 'This is a test form submission.'
    }
  }

  let publicKey: string
  let privateKey: string

  const read = async (content: Uint8Array, encryptedKey: string, key: string) =>
    JSON.parse(new TextDecoder().decode(await decryptFileContent(content, encryptedKey, hexToBytes(key))))

  beforeEach(async () => {
    vi.clearAllMocks()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    uploads.clear()
    const pair = await generateKeyPair()
    publicKey = bytesToHex(pair.publicKey)
    privateKey = bytesToHex(pair.privateKey)
    mocks.getUserProfile.mockResolvedValue({ publicKey })
    mocks.createFileWithSharing.mockResolvedValue('new-file-id')
    mocks.uploadOrQueue.mockImplementation(async (path: string, data: Uint8Array) => { uploads.set(path, data) })
  })

  describe('saving', () => {
    it('stores a new form so that only its owner can read it', async () => {
      expect(await formFiles.saveFormAsFile(mockFormData, USER, privateKey, null)).toBe('new-file-id')

      const record = mocks.createFileWithSharing.mock.calls[0][0]
      expect(record.owner).toBe(USER)
      expect(record.sharedWith).toEqual([USER])
      expect(record.storagePath).toMatch(/^files\/test-user-123\//)
      const stored = uploads.get(record.storagePath)!
      expect(JSON.stringify(record) + new TextDecoder().decode(stored)).not.toMatch(/John Doe|john\.doe/)

      expect((await read(stored, record.encryptedKeys[USER], privateKey)).data).toEqual(mockFormData.data)
      const stranger = bytesToHex((await generateKeyPair()).privateKey)
      await expect(read(stored, record.encryptedKeys[USER], stranger)).rejects.toThrow()
    })

    it('updates a shared form without locking out the people it is shared with', async () => {
      const friend = await generateKeyPair()
      const { encryptedKeys } = await encryptForMultipleRecipients(new Uint8Array([1]), [
        { userId: USER, publicKey: hexToBytes(publicKey) },
        { userId: 'friend', publicKey: friend.publicKey },
      ])
      mocks.getFile.mockResolvedValue({ id: 'form-file', encryptedKeys })

      const edited = { ...mockFormData, data: { ...mockFormData.data, notes: 'Edited' } }
      await formFiles.updateFormFile('form-file', edited, USER, privateKey)

      const [fileId, update] = mocks.updateFile.mock.calls[0]
      expect(fileId).toBe('form-file')
      expect(update).not.toHaveProperty('encryptedKeys')
      const stored = uploads.get(update.storagePath)!
      expect((await read(stored, encryptedKeys[USER], privateKey)).data.notes).toBe('Edited')
      expect((await read(stored, encryptedKeys.friend, bytesToHex(friend.privateKey))).data.notes).toBe('Edited')
    })

    it.each([['no profile', null], ['no public key', { publicKey: null }]])('refuses to save with %s', async (_, profile) => {
      mocks.getUserProfile.mockResolvedValue(profile)
      await expect(formFiles.saveFormAsFile(mockFormData, USER, privateKey, null)).rejects.toThrow('Form save failed')
      expect(uploads.size).toBe(0)
      expect(mocks.createFileWithSharing).not.toHaveBeenCalled()
    })

    it('reports a failed upload and records no file', async () => {
      mocks.uploadOrQueue.mockRejectedValue(new Error('Upload failed'))
      await expect(formFiles.saveFormAsFile(mockFormData, USER, privateKey, null)).rejects.toThrow('Upload failed')
      expect(mocks.createFileWithSharing).not.toHaveBeenCalled()
    })

    it('reports a failed database write', async () => {
      mocks.createFileWithSharing.mockRejectedValue(new Error('Database error'))
      await expect(formFiles.saveFormAsFile(mockFormData, USER, privateKey, null)).rejects.toThrow('Database error')
    })
  })

  it('recognises form files by extension', () => {
    expect(formFiles.isFormFile('document.form')).toBe(true)
    for (const name of ['document.pdf', 'file.txt', 'form', '']) expect(formFiles.isFormFile(name)).toBe(false)
  })

  it('takes the display name and type from "Name.type.form"', () => {
    expect(formFiles.getFormDisplayName('Personal Info.form')).toBe('Personal Info')
    expect(formFiles.getFormDisplayName('MyPassword.password.form')).toBe('MyPassword')
    expect(formFiles.getFormDisplayName('noextension')).toBe('noextension')
    expect(formFiles.getFormTypeFromFilename('MyPassword.password.form')).toBe('password')
    expect(formFiles.getFormTypeFromFilename('Personal Info.form')).toBeNull()
  })

  it('validates the title field and field formats', () => {
    expect(formFiles.validateForm(mockFormData)).toEqual({ isValid: true, errors: [] })
    const bad = { ...mockFormData, data: { name: ' ', email: 'not-an-address' } }
    expect(formFiles.validateForm(bad).errors).toEqual([
      'Full Name is required',
      'Email Address must be a valid email address',
    ])
  })
})
