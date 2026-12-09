import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { WorkspaceDO } from './workspace/do';

export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  /** Uploaded issue files, keyed ws/<workspaceId>/<attachmentId>. */
  FILES: R2Bucket;
  WORKSPACE: DurableObjectNamespace<WorkspaceDO>;
  EMAIL_MODE: 'resend' | 'outbox';
  EMAIL_FROM: string;
  RESEND_API_KEY?: string;
  SIGNUP_ALLOWLIST: string;
  APP_ORIGINS: string;
  RP_ID: string;
  LINK_LIMIT_PER_IP: string;
  /** Passkey challenges per IP per 10 minutes; defaults to 30 when unset. */
  PASSKEY_LIMIT_PER_IP?: string;
  /** OAuth client registrations per IP per hour; defaults to 10 when unset. */
  OAUTH_REGISTER_LIMIT_PER_IP?: string;
  OAUTH_KV: KVNamespace;
  /** Injected by the OAuth provider on every request it forwards to a handler. */
  OAUTH_PROVIDER: OAuthHelpers;
  PUBLIC_ORIGIN: string;
}
