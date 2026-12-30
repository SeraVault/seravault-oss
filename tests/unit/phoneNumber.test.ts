import { expect, it, vi } from 'vitest'
import { formatPhoneNumber } from '@/components/PhoneAuth'

vi.mock('@/backend/BackendService', () => ({ backendService: {} }))

it.each([
  ['+44 7700 900123', '+447700900123'],
  ['0044 7700 900123', '+447700900123'],
  ['(555) 010-1234', '+15550101234'],
  ['1 555 010 1234', '+15550101234'],
  ['', ''],
])('reads %j as %j', (typed, expected) => {
  expect(formatPhoneNumber(typed)).toBe(expected)
})
