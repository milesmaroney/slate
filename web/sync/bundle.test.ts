import { describe, expect, it } from 'vitest';
import { SCHEMA_VERSION } from '../../shared/schema-version';
import { staleBundleAction } from './bundle';

describe('staleBundleAction (FM-36)', () => {
  it('does nothing when the server schema is not newer than the bundle', () => {
    expect(staleBundleAction({ serverVersion: 3, bundleVersion: 3, hasPending: false, reloadedFor: null })).toBe('none');
    expect(staleBundleAction({ serverVersion: 2, bundleVersion: 3, hasPending: true, reloadedFor: null })).toBe('none');
  });

  it('reloads at once when nothing is waiting to be sent', () => {
    expect(staleBundleAction({ serverVersion: 4, bundleVersion: 3, hasPending: false, reloadedFor: null })).toBe('reload');
  });

  it('asks instead of reloading when there are unsent edits', () => {
    expect(staleBundleAction({ serverVersion: 4, bundleVersion: 3, hasPending: true, reloadedFor: null })).toBe('prompt');
  });

  it('asks instead of looping when a reload for this version already came back with an old bundle', () => {
    expect(staleBundleAction({ serverVersion: 4, bundleVersion: 3, hasPending: false, reloadedFor: 4 })).toBe('prompt');
    expect(staleBundleAction({ serverVersion: 5, bundleVersion: 3, hasPending: false, reloadedFor: 4 })).toBe('reload');
  });

  it('defaults to the version this bundle was built with', () => {
    expect(staleBundleAction({ serverVersion: SCHEMA_VERSION, hasPending: false, reloadedFor: null })).toBe('none');
    expect(staleBundleAction({ serverVersion: SCHEMA_VERSION + 1, hasPending: false, reloadedFor: null })).toBe('reload');
  });
});
