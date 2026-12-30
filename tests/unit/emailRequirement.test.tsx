import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  user: null as any, live: null as any, privateKey: null as string | null, profile: null as any,
  link: vi.fn(), verify: vi.fn(), refresh: vi.fn(), logout: vi.fn(), update: vi.fn(),
}))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, d: string) => d, i18n: { language: 'en' } }),
}))
vi.mock('../../src/auth/AuthContext', () => ({
  useAuth: () => ({ user: h.user, refreshUser: h.refresh, logout: h.logout }),
}))
vi.mock('../../src/auth/PassphraseContext', () => ({ usePassphrase: () => ({ privateKey: h.privateKey }) }))
vi.mock('../../src/backend/BackendService', () => ({
  backendService: { auth: {
    getCurrentUser: () => h.live, linkEmailPassword: h.link, sendEmailVerification: h.verify,
  } },
}))
vi.mock('../../src/database', () => ({
  subscribeToUserProfile: (_uid: string, cb: (p: any) => void) => { cb(h.profile); return () => {} },
  updateUserProfile: h.update,
}))
import EmailRequirement from '../../src/components/EmailRequirement'

const NEW = { termsAcceptedAt: 'x' }
const EXISTING = { termsAcceptedAt: 'x', publicKey: 'pk' }
const fill = (email: string, pw = 'Str0ng!Passw0rd', confirm = pw) => {
  fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: email } })
  fireEvent.change(screen.getByLabelText(/^Sign-in password/), { target: { value: pw } })
  fireEvent.change(screen.getByLabelText(/^Confirm password/), { target: { value: confirm } })
  fireEvent.click(screen.getByRole('button', { name: 'Add email' }))
}

describe('EmailRequirement', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    h.user = h.live = { uid: 'u', email: null }
    h.privateKey = null
    h.profile = NEW
    h.link.mockResolvedValue(undefined)
    h.verify.mockResolvedValue(undefined)
    h.update.mockResolvedValue(undefined)
  })

  it('shows nothing to an account with an email', () => {
    h.user = { uid: 'u', email: 'a@b.co' }
    render(<EmailRequirement />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('trusts the live user when the context copy is stale', () => {
    h.live = { uid: 'u', email: 'a@b.co' }
    render(<EmailRequirement />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('new account: required, with sign out but no way to skip', () => {
    render(<EmailRequirement />)
    expect(screen.getByText('Add an email to finish setting up your account')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Not now' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(h.logout).toHaveBeenCalled()
  })
  it('new account: waits for the terms to be accepted', () => {
    h.profile = {}
    render(<EmailRequirement />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('existing account: never covers the unlock screen', () => {
    h.profile = EXISTING
    render(<EmailRequirement />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
  it('existing account: can skip, then gets a dismissible reminder', async () => {
    h.profile = EXISTING
    h.privateKey = 'k'
    render(<EmailRequirement />)
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(h.update).toHaveBeenCalledWith('u', { emailPromptSkippedAt: expect.any(String) })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByText(/Your account has no email/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(sessionStorage.getItem('emailReminderDismissed')).toBe('true')
  })
  it('links the email, refreshes the user and sends verification', async () => {
    render(<EmailRequirement />)
    fill(' me@example.com ')
    await waitFor(() => expect(h.link).toHaveBeenCalledWith('me@example.com', 'Str0ng!Passw0rd'))
    await waitFor(() => expect(h.refresh).toHaveBeenCalled())
    expect(h.verify).toHaveBeenCalledWith('en')
  })
  it('rejects a bad email and mismatched passwords', () => {
    render(<EmailRequirement />)
    fill('nope')
    expect(screen.getByText('Please enter a valid email address')).toBeTruthy()
    fill('me@example.com', 'Str0ng!Passw0rd', 'different')
    expect(screen.getByText('Passwords do not match')).toBeTruthy()
    expect(h.link).not.toHaveBeenCalled()
  })
  it('explains when the email belongs to another account', async () => {
    h.link.mockRejectedValue({ code: 'auth/email-already-in-use' })
    render(<EmailRequirement />)
    fill('me@example.com')
    expect(await screen.findByText(/already belongs to a SeraVault account/)).toBeTruthy()
    expect(h.refresh).not.toHaveBeenCalled()
  })
})
