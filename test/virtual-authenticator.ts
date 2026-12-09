import { isoBase64URL, isoCBOR } from '@simplewebauthn/server/helpers';

const RP_ID = 'slate.test';
const ORIGIN = 'https://slate.test';
const enc = new TextEncoder();

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const b64 = (bytes: Uint8Array) => isoBase64URL.fromBuffer(bytes as never);
const sha256 = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));

/** An ASN.1 DER INTEGER from an unsigned big-endian value. */
function derInt(bytes: Uint8Array): Uint8Array {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  const body = bytes.slice(i);
  const padded = body[0] & 0x80 ? concat(new Uint8Array([0]), body) : body;
  return concat(new Uint8Array([0x02, padded.length]), padded);
}

/** WebCrypto's raw r||s ECDSA signature as the DER the WebAuthn verifier expects. */
function derSignature(raw: Uint8Array): Uint8Array {
  const body = concat(derInt(raw.slice(0, 32)), derInt(raw.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

/** A software ES256 authenticator, enough to complete Slate's registration and login ceremonies in worker tests. */
export async function virtualAuthenticator() {
  const keys = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', keys.publicKey)) as { x: string; y: string };
  const credentialId = b64(crypto.getRandomValues(new Uint8Array(16)));
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, isoBase64URL.toBuffer(jwk.x) as never],
      [-3, isoBase64URL.toBuffer(jwk.y) as never],
    ]) as never,
  );
  const header = async (flags: number, counter: number) => {
    const count = new Uint8Array(4);
    new DataView(count.buffer).setUint32(0, counter);
    return concat(await sha256(enc.encode(RP_ID)), new Uint8Array([flags]), count);
  };
  const clientData = (type: string, challenge: string) => enc.encode(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false }));

  return {
    credentialId,
    /** The `response` body for /api/auth/passkey/register/verify, answering `challenge` from the options. */
    async register(challenge: string) {
      const credIdBytes = isoBase64URL.toBuffer(credentialId) as unknown as Uint8Array;
      const idLen = new Uint8Array([credIdBytes.length >> 8, credIdBytes.length & 0xff]);
      const authData = concat(await header(0x45, 0), new Uint8Array(16), idLen, credIdBytes, cose as Uint8Array);
      const attestationObject = isoCBOR.encode(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]) as never);
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: { clientDataJSON: b64(clientData('webauthn.create', challenge)), attestationObject: b64(attestationObject as Uint8Array), transports: ['internal'] },
        clientExtensionResults: {},
      };
    },
    /** The `response` body for /api/auth/passkey/login/verify, answering `challenge` from the options. */
    async login(challenge: string, counter = 1) {
      const authData = await header(0x05, counter);
      const clientDataJSON = clientData('webauthn.get', challenge);
      const signed = concat(authData, await sha256(clientDataJSON));
      const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, signed as BufferSource));
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: { clientDataJSON: b64(clientDataJSON), authenticatorData: b64(authData), signature: b64(derSignature(raw)) },
        clientExtensionResults: {},
      };
    },
  };
}
