import { describe, expect, test } from 'bun:test';
import { compareRuntimeVersions, isNewer } from '../src/server/runtimes.ts';

describe('runtime versions', () => {
  test('compares dotted numbers', () => {
    expect(compareRuntimeVersions('2.1.340', '2.1.332')).toBeGreaterThan(0);
    expect(compareRuntimeVersions('0.172.0', '0.174.0-alpha.7')).toBeLessThan(0);
    expect(compareRuntimeVersions('v0.23.4', '0.23.4')).toBe(0);
  });

  test('says when a newer build is out', () => {
    expect(isNewer('2.1.340', '2.1.332')).toBe(true);
    expect(isNewer('2.1.332', '2.1.332')).toBe(false);
    // On a newer prerelease than the channel's latest: nothing to update to.
    expect(isNewer('0.172.0', '0.174.0-alpha.7')).toBe(false);
    // Cursor builds: a later date, or the same date with another build.
    expect(isNewer('2026.11.25-a1b2c3d', '2026.11.22-e9042b2')).toBe(true);
    expect(isNewer('2026.11.22-f00ba12', '2026.11.22-e9042b2')).toBe(true);
    expect(isNewer('2026.11.22-e9042b2', '2026.11.22-e9042b2')).toBe(false);
  });
});
