import { useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { KeyRound, X, AlertTriangle } from 'lucide-react';
import {
  AI_KEY_SCOPES, AI_KEY_PRESETS, AI_KEY_APPROVAL_CATEGORIES, AI_KEY_EXPIRY_DAYS, AI_KEY_DEFAULT_EXPIRY_DAYS,
  AI_CONNECTOR_REDIRECT_URIS, AI_CONNECTOR_MAX_REDIRECT_URIS,
  aiKeyPresetScopes, normalizeAiKeyDomain, normalizeAiConnectorRedirectUri,
  type AiAccessKey, type AiAccessKeyCreated, type AiKeyApprovalCategory, type AiKeyGrantable, type AiKeyPerimeterMode,
  type AiKeyPresetId, type AiKeyScope,
} from '@oblihub/shared';
import { aiKeysApi, apiError } from '@/api/aiKeys.api';

export const SCOPE_INFO: Record<AiKeyScope, { label: string; help: string }> = {
  'stacks.read': { label: 'Read stacks', help: 'Stacks, containers, available updates, history, resources; compose files with secrets masked.' },
  'logs.read': { label: 'Read logs', help: 'Container logs and deploy logs (bounded in lines and size).' },
  'updates.run': { label: 'Updates', help: 'Check for new images, pull, update a container or a stack.' },
  'stacks.power': { label: 'Power', help: 'Start, stop, restart, sleep and wake containers.' },
  'stacks.deploy': { label: 'Deploy', help: 'Deploy, redeploy, pull and roll back a managed stack.' },
  'compose.write': { label: 'Write compose', help: 'Edit the compose file and .env of its managed stacks (the agent may generate secrets), and the limits and priority of its stacks (Resources tab, MPS excepted). Never privileged containers, host network/PID or host-root mounts.' },
  'stacks.create': { label: 'Create stacks', help: 'Create managed stacks on the allowed engines: they join the key automatically.' },
  'stacks.delete': { label: 'Delete stacks', help: 'Down / delete a stack. Always waits for your approval with 2FA.' },
  'console': { label: 'Console', help: 'Run a command or open an interactive shell in a container of its stacks (needs ALLOW_CONSOLE).' },
  'proxy.read': { label: 'Read proxy', help: 'Proxy hosts that serve its stacks.' },
  'proxy.manage': { label: 'Manage proxy', help: 'Publish its containers: proxy hosts under its domains, towards its own containers only, with Let\'s Encrypt. Deletes only what it created. Never raw nginx config.' },
};

const PRESET_LABEL: Record<AiKeyPresetId, string> = {
  readonly: 'Read only', updates: 'Updates only', stack: 'Manage one stack', multistack: 'Manage several stacks', autonomous: 'Autonomous creation', all: 'Everything',
};
const PRESET_HELP: Record<AiKeyPresetId, string> = {
  readonly: 'Supervision: reads stacks, logs and proxy hosts; changes nothing.',
  updates: 'Keeps images up to date (check / pull / update) and reads the logs.',
  stack: 'One stack end to end (diagnose and fix: logs, console, compose, deploy). No creation, no proxy writes.',
  multistack: 'Several stacks (or all) end to end, and their proxy hosts under the domains given.',
  autonomous: 'Creates its own stacks and works on them only (no existing stack), publishes them under the domains given, without waiting for you (deletion still does).',
  all: 'Every right you hold, on every stack, engine and domain.',
};
const APPROVAL_LABEL: Record<AiKeyApprovalCategory, string> = {
  console: 'Console commands / shells', compose: 'Compose and .env writes', deploy: 'Deploy, stop and power actions', proxy: 'Proxy host changes',
};

const input = 'w-full rounded-lg border border-border bg-bg-tertiary px-3 py-2 text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-accent';
const linesOf = (s: string) => s.split(/\s+/).map((x) => x.trim()).filter(Boolean);
const listOf = (s: string) => s.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);

interface Props {
  grantable: AiKeyGrantable;
  /** Edit an existing key, or create a new one. */
  existing?: AiAccessKey;
  onClose: () => void;
  onCreated?: (c: AiAccessKeyCreated) => void;
  onSaved?: (k: AiAccessKey) => void;
}

export function AiKeyModal({ grantable, existing, onClose, onCreated, onSaved }: Props) {
  const [kind, setKind] = useState<'key' | 'connector'>(existing?.kind ?? 'key');
  const [name, setName] = useState(existing?.name ?? '');
  const [scopes, setScopes] = useState<AiKeyScope[]>(existing?.scopes ?? ['stacks.read', 'logs.read']);
  const [approvals, setApprovals] = useState<AiKeyApprovalCategory[]>(existing?.approvals ?? [...AI_KEY_APPROVAL_CATEGORIES]);
  const [stackScope, setStackScope] = useState<AiKeyPerimeterMode>(existing?.stackScope ?? 'selected');
  const [stackIds, setStackIds] = useState<number[]>(existing?.stackIds ?? []);
  const [engineScope, setEngineScope] = useState<AiKeyPerimeterMode>(existing?.engineScope ?? 'all');
  const [engineIds, setEngineIds] = useState<number[]>(existing?.engineIds ?? []);
  const [domainScope, setDomainScope] = useState<AiKeyPerimeterMode>(existing?.domainScope ?? 'selected');
  const [domains, setDomains] = useState((existing?.domains ?? []).join('\n'));
  const [ips, setIps] = useState((existing?.allowedIps ?? []).join('\n'));
  const [redirects, setRedirects] = useState((existing?.redirectUris ?? AI_CONNECTOR_REDIRECT_URIS).join('\n'));
  const [expiryDays, setExpiryDays] = useState<number>(existing ? -1 : AI_KEY_DEFAULT_EXPIRY_DAYS);
  const [totpCode, setTotpCode] = useState('');
  const [busy, setBusy] = useState(false);

  const grant = grantable.scopes;
  const toggle = <T,>(list: T[], v: T): T[] => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  const applyPreset = (id: AiKeyPresetId) => {
    const p = AI_KEY_PRESETS.find((x) => x.id === id)!;
    setScopes(aiKeyPresetScopes(p, grant));
    if (!p.stackScopes.includes(stackScope)) setStackScope(p.stackScopes[0]);
    if (p.maxStacks === 0) setStackIds([]);
    else if (p.maxStacks !== null && stackIds.length > p.maxStacks) setStackIds(stackIds.slice(0, p.maxStacks));
    setApprovals([...p.approvals]);
    if (p.domains === 'all') { setDomainScope(grant.includes('proxy.manage') && grantable.isAdmin ? 'all' : 'selected'); setDomains(''); }
    if (p.domains === 'none') { setDomainScope('selected'); setDomains(''); }
    if (p.domains === 'pick') setDomainScope('selected');
  };

  const isConnector = (existing?.kind ?? kind) === 'connector';
  const redirectList = useMemo(() => linesOf(redirects), [redirects]);
  const badRedirects = useMemo(() => redirectList.filter((u) => !normalizeAiConnectorRedirectUri(u)), [redirectList]);
  const redirectsDefault = redirectList.length === AI_CONNECTOR_REDIRECT_URIS.length && redirectList.every((u) => AI_CONNECTOR_REDIRECT_URIS.includes(u));
  const badDomains = useMemo(() => listOf(domains).filter((d) => !normalizeAiKeyDomain(d)), [domains]);
  const canProxy = scopes.includes('proxy.manage');
  const canCreate = scopes.includes('stacks.create');
  const factor = grantable.secondFactor;

  const submit = async () => {
    if (factor === 'none') { toast.error('Enable two-factor authentication first'); return; }
    if (badDomains.length) { toast.error(`Invalid domain: ${badDomains[0]}`); return; }
    if (isConnector && badRedirects.length) { toast.error(`Invalid redirect URI: ${badRedirects[0]}`); return; }
    if (isConnector && (redirectList.length === 0 || redirectList.length > AI_CONNECTOR_MAX_REDIRECT_URIS)) {
      toast.error(`1 to ${AI_CONNECTOR_MAX_REDIRECT_URIS} redirect URIs`); return;
    }
    const payload = {
      ...(existing ? {} : { kind }),
      name: name.trim(),
      scopes,
      approvals,
      stackScope,
      stackIds: stackScope === 'selected' ? stackIds : [],
      engineScope: canCreate ? engineScope : 'selected' as const,
      engineIds: canCreate && engineScope === 'selected' ? engineIds : [],
      domainScope: canProxy ? domainScope : 'selected' as const,
      domains: canProxy && domainScope === 'selected' ? listOf(domains) : [],
      allowedIps: listOf(ips),
      ...(isConnector ? { redirectUris: redirectsDefault ? null : redirectList } : {}),
      ...(expiryDays === -1 ? {} : { expiresAt: expiryDays ? new Date(Date.now() + expiryDays * 86_400_000).toISOString() : null }),
      totpCode: totpCode.trim(),
    };
    setBusy(true);
    try {
      if (existing) {
        const k = await aiKeysApi.update(existing.id, payload);
        toast.success('Key updated');
        onSaved?.(k);
      } else {
        onCreated?.(await aiKeysApi.create(payload));
      }
    } catch (err) {
      toast.error(apiError(err, existing ? 'Could not update the key' : 'Could not create the key'));
    } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="rounded-xl border border-border bg-bg-primary w-full max-w-3xl shadow-2xl max-h-[92vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-3 border-b border-border flex items-center gap-2 sticky top-0 bg-bg-primary z-10">
          <KeyRound size={16} className="text-accent" />
          <h2 className="text-sm font-semibold text-text-primary">{existing ? `Edit ${existing.name}` : 'New AI access key'}</h2>
          <button onClick={onClose} className="ml-auto text-text-muted hover:text-text-primary"><X size={16} /></button>
        </div>
        <div className="p-5 space-y-5">
          {!existing && (
            <div>
              <span className="text-xs text-text-muted block mb-1">Type</span>
              <div className="flex bg-bg-tertiary rounded-lg p-0.5 w-fit">
                {([['key', 'Key — Claude Code, any MCP client (Bearer)'], ['connector', 'Connector — claude.ai, Claude Desktop, other AI clients (OAuth)']] as const).map(([k, label]) => (
                  <button key={k} type="button" onClick={() => setKind(k)}
                    className={`px-3 py-1 text-xs rounded-md ${kind === k ? 'bg-accent text-white' : 'text-text-muted hover:text-text-primary'}`}>{label}</button>
                ))}
              </div>
            </div>
          )}

          <label className="block">
            <span className="text-xs text-text-muted block mb-1">Name</span>
            <input className={input} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} placeholder="Claude — my stacks" />
          </label>

          <div>
            <span className="text-xs text-text-muted block mb-1">Preset</span>
            <div className="flex flex-wrap gap-1.5">
              {AI_KEY_PRESETS.map((p) => (
                <button key={p.id} type="button" title={PRESET_HELP[p.id]} onClick={() => applyPreset(p.id)}
                  className="px-3 py-1 text-xs rounded-md border border-border text-text-secondary hover:border-accent hover:text-text-primary">
                  {PRESET_LABEL[p.id]}
                </button>
              ))}
            </div>
          </div>

          <div>
            <span className="text-xs text-text-muted block mb-1">Rights</span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {AI_KEY_SCOPES.map((s) => {
                const allowed = grant.includes(s);
                const on = scopes.includes(s);
                return (
                  <label key={s} className={`flex gap-2 rounded-lg border p-2.5 text-xs ${on ? 'border-accent bg-accent/5' : 'border-border'} ${allowed ? 'cursor-pointer' : 'opacity-40 cursor-not-allowed'}`}>
                    <input type="checkbox" disabled={!allowed} checked={on} onChange={() => setScopes(toggle(scopes, s))} className="mt-0.5" />
                    <span>
                      <span className="block font-medium text-text-primary">{SCOPE_INFO[s].label}</span>
                      <span className="text-text-muted">{allowed ? SCOPE_INFO[s].help : 'You do not hold this permission.'}</span>
                    </span>
                  </label>
                );
              })}
            </div>
            <p className="text-[11px] text-text-muted mt-1.5">Never granted to a key: users, teams, roles, settings, SSO, bans, AI keys, approvals, Oblihub's own containers, Docker images/networks/volumes.</p>
          </div>

          <div>
            <span className="text-xs text-text-muted block mb-1">Ask my approval (2FA) before</span>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {AI_KEY_APPROVAL_CATEGORIES.map((c) => (
                <label key={c} className="flex items-center gap-1.5 text-xs text-text-secondary">
                  <input type="checkbox" checked={approvals.includes(c)} onChange={() => setApprovals(toggle(approvals, c))} /> {APPROVAL_LABEL[c]}
                </label>
              ))}
            </div>
            <p className="text-[11px] text-text-muted mt-1">Deleting a stack always waits for your approval.</p>
          </div>

          <div>
            <span className="text-xs text-text-muted block mb-1">Stacks</span>
            <div className="flex gap-4 text-xs text-text-secondary mb-2">
              <label className="flex items-center gap-1.5"><input type="radio" checked={stackScope === 'selected'} onChange={() => setStackScope('selected')} /> Only the stacks below (+ the ones it creates)</label>
              <label className="flex items-center gap-1.5"><input type="radio" checked={stackScope === 'all'} onChange={() => setStackScope('all')} /> Every stack I can see (future ones too)</label>
            </div>
            {stackScope === 'selected' && (
              <div className="max-h-40 overflow-y-auto rounded-lg border border-border p-2 grid grid-cols-1 sm:grid-cols-2 gap-1">
                {grantable.stacks.length === 0 && <span className="text-xs text-text-muted">No stack visible to you.</span>}
                {grantable.stacks.map((s) => (
                  <label key={s.id} className="flex items-center gap-1.5 text-xs text-text-primary">
                    <input type="checkbox" checked={stackIds.includes(s.id)} onChange={() => setStackIds(toggle(stackIds, s.id))} />
                    <span className="truncate">{s.name}</span>
                    {s.engineId != null && <span className="text-text-muted">· {grantable.engines.find((e) => e.id === s.engineId)?.name ?? `#${s.engineId}`}</span>}
                  </label>
                ))}
              </div>
            )}
          </div>

          {canCreate && (
            <div>
              <span className="text-xs text-text-muted block mb-1">Engines where it may create stacks</span>
              <div className="flex gap-4 text-xs text-text-secondary mb-2">
                <label className="flex items-center gap-1.5"><input type="radio" checked={engineScope === 'all'} onChange={() => setEngineScope('all')} /> Every engine</label>
                <label className="flex items-center gap-1.5"><input type="radio" checked={engineScope === 'selected'} onChange={() => setEngineScope('selected')} /> Only these</label>
              </div>
              {engineScope === 'selected' && (
                <div className="flex flex-wrap gap-3">
                  {grantable.engines.map((e) => (
                    <label key={e.id} className="flex items-center gap-1.5 text-xs text-text-primary">
                      <input type="checkbox" checked={engineIds.includes(e.id)} onChange={() => setEngineIds(toggle(engineIds, e.id))} /> {e.name}
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}

          {canProxy && (
            <div>
              <span className="text-xs text-text-muted block mb-1">Domains</span>
              <p className="text-[11px] text-text-muted mb-1.5">The key may publish its containers under these domains (example.com allows app.example.com). Without a domain, it only edits the proxy hosts that already serve its stacks.</p>
              <div className="flex gap-4 text-xs text-text-secondary mb-2">
                <label className="flex items-center gap-1.5"><input type="radio" checked={domainScope === 'selected'} onChange={() => setDomainScope('selected')} /> Only the domains below</label>
                <label className={`flex items-center gap-1.5 ${grantable.isAdmin ? '' : 'opacity-40'}`}><input type="radio" disabled={!grantable.isAdmin} checked={domainScope === 'all'} onChange={() => setDomainScope('all')} /> Every domain</label>
              </div>
              {domainScope === 'selected' && (
                <textarea className={`${input} font-mono h-16`} value={domains} onChange={(e) => setDomains(e.target.value)} placeholder="example.com" />
              )}
              {badDomains.length > 0 && <p className="text-[11px] text-status-down mt-1">Invalid: {badDomains.join(', ')}</p>}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block">
              <span className="text-xs text-text-muted block mb-1">Expiry</span>
              <select className={input} value={expiryDays} onChange={(e) => setExpiryDays(Number(e.target.value))}>
                {existing && <option value={-1}>Keep ({existing.expiresAt ? new Date(existing.expiresAt).toLocaleDateString() : 'never'})</option>}
                {AI_KEY_EXPIRY_DAYS.map((d) => <option key={d} value={d}>{d === 0 ? 'never' : d === 365 ? '1 year' : `${d} days`}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="text-xs text-text-muted block mb-1">Allowed addresses {grantable.requireIp ? '(required)' : '(optional)'}</span>
              <textarea className={`${input} font-mono h-16`} value={ips} onChange={(e) => setIps(e.target.value)} placeholder="203.0.113.0/24" />
            </label>
          </div>
          {listOf(ips).length === 0 && (
            <div className="flex gap-2 text-xs text-status-pending border border-status-pending/40 rounded-lg p-2">
              <AlertTriangle size={14} className="shrink-0 mt-0.5" />
              Without an address the key works from anywhere, and an open key keeps the strict mode off for every key (addresses outside every key are then not banned at once).
            </div>
          )}

          {isConnector && (
            <div>
              <div className="flex items-center mb-1">
                <span className="text-xs text-text-muted">Redirect URIs (where the AI client receives the authorization)</span>
                {!redirectsDefault && (
                  <button type="button" onClick={() => setRedirects(AI_CONNECTOR_REDIRECT_URIS.join('\n'))}
                    className="ml-auto text-[11px] text-accent hover:underline">Reset to Claude</button>
                )}
              </div>
              <textarea className={`${input} font-mono h-24 text-xs`} value={redirects} onChange={(e) => setRedirects(e.target.value)} spellCheck={false} />
              <p className="text-[11px] text-text-muted mt-1">
                One per line, compared exactly. Claude's callbacks by default; for another AI client (ChatGPT, Le Chat, LibreChat…), put the
                callback URL its connector settings show. https only (http on localhost, always allowed). The consent page shows the host the authorization goes to.
              </p>
              {badRedirects.length > 0 && <p className="text-[11px] text-status-down mt-1">Invalid: {badRedirects.join(', ')}</p>}
            </div>
          )}

          <label className="block">
            <span className="text-xs text-text-muted block mb-1">
              {factor === 'obligate' ? 'Code of your Obligate authenticator' : factor === 'local' ? 'Code of your authenticator' : 'Two-factor authentication required'}
            </span>
            <input className={`${input} font-mono tracking-widest w-40`} value={totpCode} inputMode="numeric" maxLength={6} disabled={factor === 'none'}
              onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))} placeholder="123456" />
            {factor === 'none' && <span className="text-[11px] text-status-down block mt-1">Enable two-factor authentication below first.</span>}
          </label>
        </div>
        <div className="px-5 py-3 border-t border-border flex justify-end gap-2 sticky bottom-0 bg-bg-primary">
          <button onClick={onClose} className="px-4 py-2 text-sm rounded-lg text-text-secondary hover:text-text-primary">Cancel</button>
          <button onClick={submit} disabled={busy || !name.trim() || scopes.length === 0 || totpCode.length !== 6}
            className="px-4 py-2 text-sm font-medium rounded-lg bg-accent text-white hover:bg-accent-hover disabled:opacity-50">
            {busy ? 'Saving…' : existing ? 'Save' : 'Create key'}
          </button>
        </div>
      </div>
    </div>
  );
}
