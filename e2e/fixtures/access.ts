import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page, TestInfo } from '@playwright/test';
import { SCHEMA_VERSION } from '../../shared/schema-version';
import { RUN_DIR } from '../helpers';

/** The project-access run records this many steps when it gets to the end (spec "Testing", steps 1–8). */
export const ACCESS_STEPS = 8;

interface Step {
  step: string;
  screenshot?: string;
  frames?: unknown;
  mcp?: unknown;
  http?: unknown;
  note?: string;
}

const steps: Step[] = [];

/** Forgets the steps of an earlier attempt (a retry runs the test again in the same worker). Call at the start of the test. */
export function resetSteps(): void {
  steps.length = 0;
}

/** Appends a step of the run to the in-memory list that `writeReport` saves. Record a step only once its checks passed. */
export function recordStep(step: string, data: Omit<Step, 'step'> = {}): void {
  steps.push({ step, ...data });
}

/**
 * Writes `RUN_DIR/project-access/report.json`: the test's real status, whether every step was recorded (`complete`),
 * and the numbered steps, each with its screenshot and the raw socket frames, MCP responses and HTTP statuses it
 * checked. A failed run lists the steps it got through.
 */
export async function writeReport(info: Pick<TestInfo, 'status' | 'expectedStatus' | 'retry'>): Promise<void> {
  const dir = path.join(RUN_DIR, 'project-access');
  await mkdir(dir, { recursive: true });
  const report = {
    run: process.env.SLATE_RUN ?? 'local',
    status: info.status ?? 'unknown',
    passed: info.status === info.expectedStatus,
    complete: steps.length === ACCESS_STEPS,
    retry: info.retry,
    steps: steps.map((s, i) => ({
      n: i + 1,
      step: s.step,
      screenshot: s.screenshot ?? null,
      frames: s.frames ?? null,
      mcp: s.mcp ?? null,
      http: s.http ?? null,
      note: s.note ?? null,
    })),
  };
  await writeFile(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
}

export interface Leak {
  where: string;
  needle: string;
}

/**
 * Every string anywhere in `value` that contains one of `needles`, with its path. A hidden parent's id is allowed in a
 * `parentId` field (spec: rows of visible issues keep their `parentId`; the client shows it as a hidden parent), so
 * `allowParent` lists ids that may appear there and nowhere else.
 */
export function leaks(value: unknown, needles: string[], allowParent: string[] = [], where = '$'): Leak[] {
  if (typeof value === 'string') {
    const parentField = /\.parentId(\[\d+\])?$/.test(where);
    return needles.filter((n) => value.includes(n) && !(parentField && allowParent.includes(n) && value === n)).map((needle) => ({ where, needle }));
  }
  if (Array.isArray(value)) return value.flatMap((v, i) => leaks(v, needles, allowParent, `${where}[${i}]`));
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => leaks(v, needles, allowParent, `${where}.${k}`));
  return [];
}

/** Every record in this browser's Slate IndexedDB databases: replicas, history and activity caches, pending edits. */
export async function idbDump(page: Page): Promise<{ db: string; store: string; key: string; value: unknown }[]> {
  return page.evaluate(async () => {
    const out: { db: string; store: string; key: string; value: unknown }[] = [];
    for (const { name } of await indexedDB.databases()) {
      if (!name?.startsWith('slate:')) continue;
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(name);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        for (const store of [...db.objectStoreNames]) {
          const [keys, values] = await Promise.all(
            (['getAllKeys', 'getAll'] as const).map(
              (kind) =>
                new Promise<unknown[]>((resolve, reject) => {
                  const req = db.transaction(store).objectStore(store)[kind]();
                  req.onsuccess = () => resolve(req.result as unknown[]);
                  req.onerror = () => reject(req.error);
                }),
            ),
          );
          keys.forEach((key, i) => out.push({ db: name, store, key: String(key), value: values[i] }));
        }
      } finally {
        db.close();
      }
    }
    return out;
  });
}

/** What the stored data leaks: every match, as `db/store/key` plus the path inside the record. */
export async function idbLeaks(page: Page, needles: string[], allowParent: string[] = []): Promise<Leak[]> {
  return (await idbDump(page)).flatMap((r) => leaks(r.value, needles, allowParent, `${r.store}/${r.key}`));
}

export type Frame = { t: string; [k: string]: unknown };

/**
 * A raw sync socket from this page (its session cookie): says hello from `seq`, then, once `ready`, sends each
 * mutation and waits for its ack or reject. Ends at the last answer, or at a `reset` or `error` frame. Returns every
 * frame received.
 */
export async function rawSync(page: Page, slug: string, seq: number, mutations: { name: string; args: unknown }[] = []): Promise<Frame[]> {
  return page.evaluate(
    ({ slug, seq, mutations, schemaVersion }) =>
      new Promise<Frame[]>((resolve, reject) => {
        const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/w/${slug}/sync`);
        const frames: Frame[] = [];
        const queue = [...mutations];
        let mid: string | null = null;
        const timer = setTimeout(() => reject(new Error(`rawSync timed out; frames: ${JSON.stringify(frames.map((f) => f.t))}`)), 15_000);
        const done = () => {
          clearTimeout(timer);
          ws.close();
          resolve(frames);
        };
        const next = () => {
          const m = queue.shift();
          if (!m) return done();
          mid = crypto.randomUUID();
          ws.send(JSON.stringify({ t: 'mutate', mid, name: m.name, args: m.args }));
        };
        ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', seq, schemaVersion }));
        ws.onmessage = (e) => {
          const frame = JSON.parse(String(e.data)) as Frame;
          frames.push(frame);
          if (frame.t === 'reset' || frame.t === 'error') return done();
          if (frame.t === 'ready' && mid === null) return next();
          if ((frame.t === 'ack' || frame.t === 'reject') && frame.mid === mid) return next();
        };
        ws.onerror = () => reject(new Error('socket error'));
      }),
    { slug, seq, mutations, schemaVersion: SCHEMA_VERSION },
  );
}

type WireChange = { seq: number; op: string; entityType: string; entityId: string; mutation: string; diff: Record<string, unknown> };

/** The changes a socket received, in order (from every `changes` frame). */
export const changesIn = (frames: Frame[]): WireChange[] => frames.filter((f) => f.t === 'changes').flatMap((f) => f.changes as WireChange[]);

/** The access placeholder: an empty `skip` with only the seq. */
export const isPlaceholder = (c: WireChange): boolean => c.op === 'skip' && c.entityType === 'inboxReads' && c.entityId === '' && Object.keys(c.diff).length === 0;

/** Frames cut down for the report: the frame type and, for changes, each change's seq, op, table and id. */
export function summarizeFrames(frames: Frame[]): unknown[] {
  return frames.map((f) =>
    f.t === 'changes'
      ? { t: f.t, seq: f.seq, changes: (f.changes as WireChange[]).map((c) => ({ seq: c.seq, op: c.op, entityType: c.entityType, entityId: c.entityId, mutation: c.mutation })) }
      : f,
  );
}
