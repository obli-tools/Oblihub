import type { Request, Response, NextFunction } from 'express';
import { AppError } from '../middleware/errorHandler';
import { config } from '../config';
import { stackService } from '../services/stack.service';
import { cleanTerminalText } from '../services/aiKeys/terminalText';
import { auditKey } from '../services/aiKeys/keyAudit';

// Bounded, non-interactive container reads / commands. The browser console and the live log view go
// through the socket; these answer one request each — what an AI agent (MCP, access key) needs.

const LOG_MAX_TAIL = 2000;
const LOG_MAX_BYTES = 256 * 1024;
const EXEC_MAX_TIMEOUT_S = 120;
const EXEC_MAX_BYTES = 128 * 1024;
const EXEC_MAX_COMMAND = 8000;

async function loadContainer(req: Request) {
  const id = parseInt(req.params.id, 10);
  const container = await stackService.getContainerById(id);
  if (!container) throw new AppError(404, 'Container not found');
  if (container.engineId == null) throw new AppError(409, "This container's engine no longer exists");
  return container;
}

export const agentContainerController = {
  /** GET /api/containers/:id/logs?tail=200&since=<unix s | ISO> */
  async logs(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const c = await loadContainer(req);
      const tail = Math.min(LOG_MAX_TAIL, Math.max(1, parseInt(String(req.query.tail ?? '200'), 10) || 200));
      let since: number | undefined;
      if (req.query.since !== undefined && req.query.since !== '') {
        const raw = String(req.query.since);
        since = /^\d{1,12}$/.test(raw) ? Number(raw) : Math.floor(new Date(raw).getTime() / 1000);
        if (!Number.isFinite(since) || since < 0) throw new AppError(400, 'since must be unix seconds or an ISO date');
      }
      const { dockerService } = await import('../services/docker.service');
      const r = await dockerService.readContainerLogs(c.dockerId, { tail, since, maxBytes: LOG_MAX_BYTES, engineId: c.engineId });
      res.json({ success: true, data: { containerId: c.id, containerName: c.containerName, tail, truncated: r.truncated, logs: cleanTerminalText(r.text) } });
    } catch (err) { next(err); }
  },

  /**
   * POST /api/containers/:id/exec { command, timeoutSec?, user?, workdir? } — access keys only (people
   * use the interactive console). Runs `/bin/sh -c <command>`; output cleaned and capped.
   */
  async exec(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.aiKey) throw new AppError(404, 'Not found');
      if (!config.allowConsole) throw new AppError(403, 'Console access is disabled on this Oblihub (ALLOW_CONSOLE)');
      const body = (req.body ?? {}) as { command?: unknown; timeoutSec?: unknown; user?: unknown; workdir?: unknown };
      if (typeof body.command !== 'string' || !body.command.trim()) throw new AppError(400, 'command is required');
      if (body.command.length > EXEC_MAX_COMMAND) throw new AppError(400, `command: at most ${EXEC_MAX_COMMAND} characters`);
      const timeoutSec = Math.min(EXEC_MAX_TIMEOUT_S, Math.max(1, Number(body.timeoutSec ?? 30) || 30));
      const user = typeof body.user === 'string' && /^[\w.-]{1,64}(:[\w.-]{1,64})?$/.test(body.user) ? body.user : undefined;
      const workdir = typeof body.workdir === 'string' && /^\/[^\0]{0,500}$/.test(body.workdir) ? body.workdir : undefined;
      const c = await loadContainer(req);
      const { dockerService } = await import('../services/docker.service');
      const k = req.aiKey;
      auditKey({ keyId: k.keyId, userId: k.userId, ip: k.ip, surface: 'shell', action: 'exec', target: `container #${c.id} ${c.containerName}`, outcome: 'ok', details: { command: body.command.slice(0, 2000), user: user ?? null } });
      const r = await dockerService.runExec(c.dockerId, body.command, { timeoutMs: timeoutSec * 1000, maxBytes: EXEC_MAX_BYTES, engineId: c.engineId, user, workdir });
      res.json({ success: true, data: { containerId: c.id, containerName: c.containerName, exitCode: r.exitCode, timedOut: r.timedOut, truncated: r.truncated, stdout: cleanTerminalText(r.stdout), stderr: cleanTerminalText(r.stderr) } });
    } catch (err) { next(err); }
  },

  /** POST /api/containers/:id/shell — access keys only: an interactive shell, then driven by the MCP shell_* tools. */
  async openShell(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      if (!req.aiKey) throw new AppError(404, 'Not found');
      if (!config.allowConsole) throw new AppError(403, 'Console access is disabled on this Oblihub (ALLOW_CONSOLE)');
      const c = await loadContainer(req);
      const { keyShells } = await import('../services/aiKeys/keyShells');
      const k = req.aiKey;
      try {
        const r = await keyShells.open({ keyId: k.keyId, userId: k.userId, ip: k.ip, containerId: c.id, containerName: c.containerName, dockerId: c.dockerId, engineId: c.engineId });
        res.json({ success: true, data: { ...r, containerId: c.id, containerName: c.containerName } });
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status) throw new AppError(status, (err as Error).message);
        throw err;
      }
    } catch (err) { next(err); }
  },
};
