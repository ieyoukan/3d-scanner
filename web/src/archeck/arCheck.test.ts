import { describe, expect, it } from 'vitest';
import { readSessionValue } from './arCheck';

describe('readSessionValue', () => {
  it('読むと例外になる値（深度が有効でないセッションの depthUsage など）は null にする', () => {
    const session = {
      get depthUsage(): string {
        throw new Error("Failed to read the 'depthUsage' property from 'XRSession'");
      },
    };
    expect(readSessionValue(() => session.depthUsage)).toBeNull();
    expect(readSessionValue(() => 'cpu-optimized')).toBe('cpu-optimized');
    expect(readSessionValue(() => undefined)).toBeNull();
  });
});
