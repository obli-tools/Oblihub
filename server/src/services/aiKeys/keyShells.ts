import crypto from 'crypto';
import type { Duplex } from 'stream';
import { cleanTerminalText } from './terminalText';
import { auditKey } from './keyAudit';
import { logger } from '../../utils/logger';

// ─── Interactive shells of AI access keys (docker exec, TTY) ─────────────────
//
// Opened through POST /api/containers/:id/shell (so the route guards, the perimeter and the owner's
// approval apply), then driven by the MCP tools shell_send / shell_read / shell_close. A shell
// belongs to the key that opened it: another key never sees it. Bounded: MAX_PER_KEY open shells,
// IDLE_MS without input, MAX_LIFE_MS in all. Every input is audited; every output is cleaned of
// terminal control codes before an agent reads it.

const MAX_PER_KEY = 3;
const IDLE_MS = 10 * 60_000;
const MAX_LIFE_MS = 60 * 60_000;
const BUFFER_MAX = 256 * 1024;
const READ_MAX = 64 * 1024;

interface Shell {
  id: string;
  keyId: number;
  userId: number;
  containerId: number;
  containerName: string;
  stream: Duplex;
  buffer: string;
  openedAt: number;
  lastInputAt: number;
  closed: boolean;
  reason: string | null;
  waiters: Array<() => void>;
}

const shells = new Map<string, Shell>();
let sweeper: NodeJS.Timeout | null = null;

function end(sh: Shell, reason: string): void {
  if (sh.closed) return;
  sh.closed = true;
  sh.reason = reason;
  try { sh.stream.end(); sh.stream.destroy(); } catch { /* already gone */ }
  for (const w of sh.waiters.splice(0)) w();
  setTimeout(() => shells.delete(sh.id), 60_000).unref();
}

function ensureSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => {
    const now = Date.now();
    for (const sh of shells.values()) {
      if (sh.closed) continue;
      if (now - sh.lastInputAt > IDLE_MS) end(sh, 'closed after 10 minutes without input');
      else if (now - sh.openedAt > MAX_LIFE_MS) end(sh, 'closed after 60 minutes');
    }
  }, 30_000);
  sweeper.unref();
}

/** Take what arrived since the last read (at most READ_MAX). */
function drain(sh: Shell): string {
  const out = sh.buffer.slice(0, READ_MAX);
  sh.buffer = sh.buffer.slice(out.length);
  return cleanTerminalText(out);
}

/** Wait for output to settle: until `quietMs` without new data, at most `maxMs`. */
function settle(sh: Shell, maxMs: number, quietMs = 700): Promise<void> {
  return new Promise((resolve) => {
    const deadline = Date.now() + maxMs;
    let last = sh.buffer.length;
    const tick = () => {
      if (sh.closed || Date.now() >= deadline) return resolve();
      if (sh.buffer.length !== last) { last = sh.buffer.length; setTimeout(tick, quietMs); return; }
      if (sh.buffer.length > 0) return resolve();
      setTimeout(tick, Math.min(quietMs, 250));
    };
    setTimeout(tick, Math.min(quietMs, 250));
  });
}

function owned(keyId: number, shellId: string): Shell {
  const sh = shells.get(shellId);
  if (!sh || sh.keyId !== keyId) throw Object.assign(new Error('Unknown shell (closed, expired, or opened by another key)'), { status: 404 });
  return sh;
}

export const keyShells = {
  async open(args: { keyId: number; userId: number; ip: string; containerId: number; containerName: string; dockerId: string; engineId: number | null }): Promise<{ shellId: string; output: string }> {
    const open = [...shells.values()].filter((s) => s.keyId === args.keyId && !s.closed);
    if (open.length >= MAX_PER_KEY) throw Object.assign(new Error(`At most ${MAX_PER_KEY} open shells per key: close one first (shell_close)`), { status: 409 });
    const { dockerService } = await import('../docker.service');
    const { stream } = await dockerService.execContainer(args.dockerId, 160, 48, args.engineId);
    const sh: Shell = {
      id: crypto.randomBytes(12).toString('base64url'), keyId: args.keyId, userId: args.userId,
      containerId: args.containerId, containerName: args.containerName, stream, buffer: '',
      openedAt: Date.now(), lastInputAt: Date.now(), closed: false, reason: null, waiters: [],
    };
    stream.on('data', (chunk: Buffer) => {
      sh.buffer += chunk.toString('utf8');
      if (sh.buffer.length > BUFFER_MAX) sh.buffer = sh.buffer.slice(-BUFFER_MAX);
    });
    stream.on('end', () => end(sh, 'the shell exited'));
    stream.on('close', () => end(sh, 'the shell exited'));
    stream.on('error', (err: Error) => { logger.warn({ err: err.message, shellId: sh.id }, 'AI key shell stream error'); end(sh, 'stream error'); });
    shells.set(sh.id, sh);
    ensureSweeper();
    auditKey({ keyId: args.keyId, userId: args.userId, ip: args.ip, surface: 'shell', action: 'shell_open', target: `container #${args.containerId} ${args.containerName}`, outcome: 'ok', details: { shellId: sh.id } });
    await settle(sh, 1500);
    return { shellId: sh.id, output: drain(sh) };
  },

  async send(keyId: number, ip: string, shellId: string, input: string, opts: { enter: boolean; waitMs: number }): Promise<{ output: string; closed: boolean; reason: string | null }> {
    const sh = owned(keyId, shellId);
    if (sh.closed) return { output: drain(sh), closed: true, reason: sh.reason };
    sh.lastInputAt = Date.now();
    auditKey({ keyId, userId: sh.userId, ip, surface: 'shell', action: 'shell_send', target: `container #${sh.containerId} ${sh.containerName}`, outcome: 'ok', details: { shellId, input: input.slice(0, 2000) } });
    sh.stream.write(opts.enter ? `${input}\n` : input);
    await settle(sh, opts.waitMs);
    return { output: drain(sh), closed: sh.closed, reason: sh.reason };
  },

  async read(keyId: number, shellId: string, waitMs: number): Promise<{ output: string; closed: boolean; reason: string | null }> {
    const sh = owned(keyId, shellId);
    if (!sh.closed && sh.buffer.length === 0) await settle(sh, waitMs);
    return { output: drain(sh), closed: sh.closed, reason: sh.reason };
  },

  close(keyId: number, shellId: string): void {
    end(owned(keyId, shellId), 'closed by the agent');
  },

  list(keyId: number): Array<{ shellId: string; containerId: number; containerName: string; openedAt: string; closed: boolean }> {
    return [...shells.values()].filter((s) => s.keyId === keyId).map((s) => ({
      shellId: s.id, containerId: s.containerId, containerName: s.containerName, openedAt: new Date(s.openedAt).toISOString(), closed: s.closed,
    }));
  },

  /** A key was revoked / its creator lost access: its shells end now. */
  closeAllForKey(keyId: number, reason: string): void {
    for (const s of shells.values()) if (s.keyId === keyId) end(s, reason);
  },
};
