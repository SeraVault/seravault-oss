import { describe, it, expect } from 'vitest';
import {
  effectiveLevel,
  canRead,
  canWrite,
  canShare,
  canDelete,
  canTransferOwnership,
  grantableLevels,
  type AclResource,
} from './permissions';

const OWNER = 'owner';
const READER = 'reader';
const WRITER = 'writer';
const FULL = 'full';
const OUTSIDER = 'outsider';

const res: AclResource = {
  owner: OWNER,
  sharedWith: [OWNER, READER, WRITER, FULL, 'grandfathered'],
  permissions: { [READER]: 'read', [WRITER]: 'write', [FULL]: 'full' },
};

describe('effectiveLevel', () => {
  it('owner is owner', () => expect(effectiveLevel(res, OWNER)).toBe('owner'));
  it('explicit read', () => expect(effectiveLevel(res, READER)).toBe('read'));
  it('explicit write', () => expect(effectiveLevel(res, WRITER)).toBe('write'));
  it('explicit full', () => expect(effectiveLevel(res, FULL)).toBe('full'));
  it('shared but no entry defaults to read (grandfathered)', () =>
    expect(effectiveLevel(res, 'grandfathered')).toBe('read'));
  it('non-shared is none', () => expect(effectiveLevel(res, OUTSIDER)).toBe('none'));
  it('empty uid is none', () => expect(effectiveLevel(res, '')).toBe('none'));
});

describe('capability gates match the permission matrix', () => {
  const table: Array<[string, string, boolean[]]> = [
    // [uid, label, [read, write, share, delete, transfer]]
    [OWNER, 'owner', [true, true, true, true, true]],
    [WRITER, 'write', [true, true, false, false, false]],
    [FULL, 'full', [true, true, true, false, false]],
    [READER, 'read', [true, false, false, false, false]],
    ['grandfathered', 'grandfathered→read', [true, false, false, false, false]],
    [OUTSIDER, 'outsider', [false, false, false, false, false]],
  ];
  for (const [uid, label, [r, w, s, d, t]] of table) {
    it(`${label}: read=${r} write=${w} share=${s} delete=${d} transfer=${t}`, () => {
      expect(canRead(res, uid)).toBe(r);
      expect(canWrite(res, uid)).toBe(w);
      expect(canShare(res, uid)).toBe(s);
      expect(canDelete(res, uid)).toBe(d);
      expect(canTransferOwnership(res, uid)).toBe(t);
    });
  }
});

describe('grantableLevels', () => {
  it('owner can grant any level', () =>
    expect(grantableLevels(res, OWNER)).toEqual(['read', 'write', 'full']));
  it('full user can grant read only (rules forbid touching permissions)', () =>
    expect(grantableLevels(res, FULL)).toEqual(['read']));
  it('write user can grant nothing', () =>
    expect(grantableLevels(res, WRITER)).toEqual([]));
  it('read user can grant nothing', () =>
    expect(grantableLevels(res, READER)).toEqual([]));
  it('outsider can grant nothing', () =>
    expect(grantableLevels(res, OUTSIDER)).toEqual([]));
});

describe('backward compatibility: resource with no permissions map', () => {
  const legacy: AclResource = { owner: OWNER, sharedWith: [OWNER, READER] };
  it('shared user defaults to read', () => expect(effectiveLevel(legacy, READER)).toBe('read'));
  it('owner still owner', () => expect(effectiveLevel(legacy, OWNER)).toBe('owner'));
  it('read user cannot write', () => expect(canWrite(legacy, READER)).toBe(false));
});
