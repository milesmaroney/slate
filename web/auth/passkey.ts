import {
  startAuthentication,
  startRegistration,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { api, forgetMe, type Me } from '../api';

/**
 * The UI shows one friendly message for NotAllowedError (see messageOf), which covers both "the user canceled" and
 * "the platform refused" (wrong RP ID, no credential, iOS policy). Log the raw error so a device check can tell
 * them apart from the console.
 */
async function logged<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    const err = e as { name?: string; message?: string; code?: string; cause?: { name?: string; message?: string } } | null;
    console.warn(`Slate passkey ${what} failed: ${err?.name ?? 'Error'}: ${err?.message ?? String(e)}`, {
      code: err?.code,
      cause: err?.cause ? `${err.cause.name}: ${err.cause.message}` : undefined,
    });
    throw e;
  }
}

export function signInWithPasskey(): Promise<Me> {
  return logged('sign-in', async () => {
    const optionsJSON = await api<PublicKeyCredentialRequestOptionsJSON>('/api/auth/passkey/login/options', { json: {} });
    const response = await startAuthentication({ optionsJSON });
    const me = await api<Me>('/api/auth/passkey/login/verify', { json: { response } });
    forgetMe(); // a new sign-in: whoever was remembered before is not who is signed in now
    return me;
  });
}

// First match wins: Edge and Opera also say Chrome, and Chrome also says Safari.
const BROWSERS: [RegExp, string][] = [
  [/Edg(e|A|iOS)?\//, 'Edge'],
  [/OPR\/|Opera/, 'Opera'],
  [/Firefox\/|FxiOS\//, 'Firefox'],
  [/Chrome\/|CriOS\//, 'Chrome'],
  [/Safari\//, 'Safari'],
];
// Android and ChromeOS also say Linux.
const SYSTEMS: [RegExp, string][] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/CrOS/, 'ChromeOS'],
  [/Macintosh|Mac OS X/, 'macOS'],
  [/Windows/, 'Windows'],
  [/Linux/, 'Linux'],
];

/**
 * A passkey's default name, from the browser that made it: "Chrome on macOS", "Safari on iPhone". Renamable after.
 * iPadOS asks for desktop sites with a Mac user agent, so a "Mac" with a touch screen is an iPad.
 */
export function passkeyName(ua = navigator.userAgent, touchPoints = navigator.maxTouchPoints ?? 0): string {
  const browser = BROWSERS.find(([re]) => re.test(ua))?.[1];
  let os = SYSTEMS.find(([re]) => re.test(ua))?.[1];
  if (os === 'macOS' && touchPoints > 1) os = 'iPad';
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? 'Passkey';
}

/** Registers a passkey for the signed-in user, named from this browser (the server marks this session as using it). */
export function addPasskey(): Promise<void> {
  return logged('registration', async () => {
    const optionsJSON = await api<PublicKeyCredentialCreationOptionsJSON>('/api/auth/passkey/register/options', { json: {} });
    const response = await startRegistration({ optionsJSON });
    await api('/api/auth/passkey/register/verify', { json: { response, name: passkeyName() } });
  });
}
