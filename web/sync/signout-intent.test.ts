import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { endSessionAndWipe, askSession, clearSignOutPending, markSignOutPending, requestSignOut, signOutPendingFor } from './signout-intent';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sign-out intent (FM-105)', () => {
  let storage: ReturnType<typeof memoryStorage>;
  beforeEach(() => {
    storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
  });

  it('the helpers round-trip', () => {
    expect(signOutPendingFor()).toBeNull();
    markSignOutPending('user-1');
    expect(storage.map.get('slate:signout-pending')).toBe('user-1');
    expect(signOutPendingFor()).toBe('user-1');
    markSignOutPending('user-2');
    expect(signOutPendingFor()).toBe('user-2');
    clearSignOutPending();
    expect(signOutPendingFor()).toBeNull();
    expect(storage.map.has('slate:signout-pending')).toBe(false);
  });

  it('sign-out intent helpers tolerate a throwing localStorage', () => {
    const boom = () => {
      throw new DOMException('denied', 'SecurityError');
    };
    vi.stubGlobal('localStorage', { getItem: boom, setItem: boom, removeItem: boom });
    expect(() => markSignOutPending('user-1')).not.toThrow();
    expect(signOutPendingFor()).toBeNull();
    expect(() => clearSignOutPending()).not.toThrow();
  });

  it('sign-out intent helpers tolerate a missing localStorage', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(() => markSignOutPending('user-1')).not.toThrow();
    expect(signOutPendingFor()).toBeNull();
    expect(() => clearSignOutPending()).not.toThrow();
  });
});

describe('askSession after a failed sign-out (FM-105)', () => {
  const answer = (status: number, body: unknown = {}) =>
    vi.stubGlobal('fetch', async () => ({ status, ok: status >= 200 && status < 300, json: async () => body }));

  it('401 means the session ended', async () => {
    answer(401);
    expect(await askSession()).toBe('ended');
  });

  it("200 with Slate's answer means still signed in", async () => {
    answer(200, { user: { id: 'u', email: 'e', name: 'n' }, workspaces: [] });
    expect(await askSession()).toBe('valid');
  });

  it('a network failure, a timeout, another status or a 200 that is not Slate is unknown', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('network');
    });
    expect(await askSession()).toBe('unknown');
    vi.stubGlobal('fetch', async () => {
      throw new DOMException('timed out', 'TimeoutError');
    });
    expect(await askSession()).toBe('unknown');
    answer(503);
    expect(await askSession()).toBe('unknown');
    vi.stubGlobal('fetch', async () => ({ status: 200, ok: true, json: async () => Promise.reject(new SyntaxError('html')) }));
    expect(await askSession()).toBe('unknown');
  });

  it('asks /api/me with a 5 s timeout', async () => {
    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) => ({ status: 401, ok: false, json: async () => ({}) }));
    vi.stubGlobal('fetch', fetchSpy);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await askSession();
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/me');
    expect(fetchSpy.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(timeout).toHaveBeenCalledWith(5_000);
    timeout.mockRestore();
  });
});

describe('requestSignOut (FM-105)', () => {
  const answer = (status: number, body: () => Promise<unknown>) => {
    const spy = vi.fn(async (_url: string, _init?: RequestInit) => ({ status, ok: status >= 200 && status < 300, json: body }));
    vi.stubGlobal('fetch', spy);
    return spy;
  };

  it("succeeds only on Slate's { ok: true }, posted to /api/auth/signout with a 10 s timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const spy = answer(200, async () => ({ ok: true }));
    await expect(requestSignOut()).resolves.toBeUndefined();
    expect(spy.mock.calls[0][0]).toBe('/api/auth/signout');
    expect(spy.mock.calls[0][1]?.method).toBe('POST');
    expect(timeout).toHaveBeenCalledWith(10_000);
    timeout.mockRestore();
  });

  it("a 200 that isn't Slate's answer is a failure", async () => {
    answer(200, async () => Promise.reject(new SyntaxError('html'))); // a captive portal's page
    await expect(requestSignOut()).rejects.toThrow();
    answer(200, async () => ({}));
    await expect(requestSignOut()).rejects.toThrow();
    answer(200, async () => ({ ok: 'yes' }));
    await expect(requestSignOut()).rejects.toThrow();
    answer(200, async () => null);
    await expect(requestSignOut()).rejects.toThrow();
  });

  it('an HTTP error or a network failure is a failure', async () => {
    answer(503, async () => ({ error: 'unavailable', message: 'Service unavailable.' }));
    await expect(requestSignOut()).rejects.toThrow();
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('network');
    });
    await expect(requestSignOut()).rejects.toThrow('network');
  });
});

describe('endSessionAndWipe (FM-105, invite page)', () => {
  let storage: ReturnType<typeof memoryStorage>;
  beforeEach(() => {
    storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
  });
  /** signout: its answer; me: the status /api/me gives afterwards. */
  const server = (signout: 'ok' | 'lost', me: number | 'network') =>
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === '/api/auth/signout') {
        if (signout === 'lost') throw new TypeError('answer lost');
        return { status: 200, ok: true, json: async () => ({ ok: true }) };
      }
      if (me === 'network') throw new TypeError('network');
      return { status: me, ok: me === 200, json: async () => ({ user: { id: 'u1' } }) };
    });

  it('a signed-out session is wiped and the mark cleared', async () => {
    server('ok', 401);
    const wipe = vi.fn(async () => {});
    expect(await endSessionAndWipe('u1', wipe)).toEqual({ ok: true });
    expect(wipe).toHaveBeenCalledOnce();
    expect(signOutPendingFor()).toBeNull();
  });

  it('the answer was lost but the session ended: wipes and continues', async () => {
    server('lost', 401);
    const wipe = vi.fn(async () => {});
    expect(await endSessionAndWipe('u1', wipe)).toEqual({ ok: true });
    expect(wipe).toHaveBeenCalledOnce();
    expect(signOutPendingFor()).toBeNull();
  });

  it('still signed in: no wipe, the mark is cleared', async () => {
    server('lost', 200);
    const wipe = vi.fn(async () => {});
    expect((await endSessionAndWipe('u1', wipe)).ok).toBe(false);
    expect(wipe).not.toHaveBeenCalled();
    expect(signOutPendingFor()).toBeNull();
  });

  it('unknown: no wipe, the mark stays', async () => {
    server('lost', 'network');
    const wipe = vi.fn(async () => {});
    expect((await endSessionAndWipe('u1', wipe)).ok).toBe(false);
    expect(wipe).not.toHaveBeenCalled();
    expect(signOutPendingFor()).toBe('u1');
  });
});
