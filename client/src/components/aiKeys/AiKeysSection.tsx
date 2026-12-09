import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Bot, Plus, Trash2, Pencil, Copy, ShieldCheck, ShieldOff, X, AlertTriangle } from 'lucide-react';
import type { AiAccessKey, AiAccessKeyCreated, AiKeyGrantable } from '@oblihub/shared';
import { aiKeysApi, apiError, type SecondFactorStatus } from '@/api/aiKeys.api';
import { AiKeyModal, SCOPE_INFO } from './AiKeyModal';
import { AiKeyApprovalsPanel } from './AiKeyApprovalsPanel';

const fmt = (d: string | null) => (d ? new Date(d).toLocaleString() : '—');

function copy(text: string, what: string) {
  navigator.clipboard.writeText(text).then(() => toast.success(`${what} copied`), () => toast.error('Copy failed'));
}

/** MCP endpoint of this Oblihub (served by the client's nginx, proxied to the server). */
export function mcpUrl(): string {
  return `${window.location.origin}/mcp`;
}

function CreatedDialog({ created, onClose }: { created: AiAccessKeyCreated; onClose: () => void }) {
  const cmd = `claude mcp add --transport http -s user oblihub ${mcpUrl()} --header "Authorization: Bearer ${created.secret}"`;
  const rows: Array<[string, string]> = created.oauth
    ? [['MCP server URL', mcpUrl()], ['OAuth Client ID', created.oauth.clientId], ['OAuth Client Secret', created.oauth.clientSecret]]
    : [['Key', created.secret], ['MCP URL', mcpUrl()], ['Claude Code', cmd]];
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="rounded-xl border border-border bg-bg-primary w-full max-w-2xl shadow-2xl">
        <div className="px-5 py-3 border-b border-border flex items-center gap-2">
          <Bot size={16} className="text-accent" />
          <h2 className="text-sm font-semibold text-text-primary">Key “{created.key.name}” created</h2>
          <button onClick={onClose} className="ml-auto text-text-muted hover:text-text-primary"><X size={16} /></button>
        </div>
        <div className="p-5 space-y-4">
          <div className="flex gap-2 text-xs text-status-pending border border-status-pending/40 rounded-lg p-2">
            <AlertTriangle size={14} className="shrink-0 mt-0.5" />
            This secret is shown only once. Only its fingerprint is stored: if you lose it, revoke the key and create a new one.
          </div>
          {created.oauth && (
            <p className="text-xs text-text-secondary">
              In claude.ai: Settings › Connectors › Add custom connector, paste the URL, then « Advanced settings » with the client id and secret.
              Another AI client: same URL, client id and secret, with its callback URL in the connector's redirect URIs.
              The client then sends you to this Oblihub to authorize it (signed in as yourself).
            </p>
          )}
          {rows.map(([label, value]) => (
            <div key={label}>
              <span className="text-xs text-text-muted block mb-1">{label}</span>
              <div className="flex gap-2">
                <code className="flex-1 rounded-lg border border-border bg-bg-tertiary px-3 py-2 text-xs text-text-primary break-all">{value}</code>
                <button onClick={() => copy(value, label)} className="px-2 rounded-lg border border-border text-text-muted hover:text-text-primary"><Copy size={14} /></button>
              </div>
            </div>
          ))}
        </div>
        <div className="px-5 py-3 border-t border-border flex justify-end">
          <button onClick={onClose} className="px-4 py-2 text-sm font-medium rounded-lg bg-accent text-white hover:bg-accent-hover">I have copied it</button>
        </div>
      </div>
    </div>
  );
}

function SecondFactorPanel({ status, onChange }: { status: SecondFactorStatus; onChange: () => void }) {
  const [setup, setSetup] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);

  if (status.factor === 'obligate') {
    return (
      <p className="text-xs text-text-muted flex items-center gap-1.5"><ShieldCheck size={13} className="text-status-up" />
        Second factor: the authenticator of your Obligate account (asked at each key creation, edit and approval).</p>
    );
  }
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); } catch (err) { toast.error(apiError(err, 'Failed')); } finally { setBusy(false); setCode(''); }
  };
  if (status.localEnabled) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
        <ShieldCheck size={13} className="text-status-up" /> Two-factor authentication enabled.
        <input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} maxLength={6} placeholder="code"
          className="w-24 rounded-md border border-border bg-bg-tertiary px-2 py-1 font-mono text-text-primary" />
        <button disabled={busy || code.length !== 6} onClick={() => run(async () => {
          if (!confirm('Disable two-factor authentication? Every AI access key of your account is revoked.')) return;
          const r = await aiKeysApi.secondFactor.disable(code);
          toast.success(`Two-factor authentication disabled (${r.revokedKeys} key(s) revoked)`);
          onChange();
        })} className="flex items-center gap-1 px-2 py-1 rounded-md border border-border text-status-down disabled:opacity-40"><ShieldOff size={12} /> Disable</button>
      </div>
    );
  }
  return (
    <div className="space-y-2 text-xs">
      <p className="text-text-muted flex items-center gap-1.5"><ShieldOff size={13} className="text-status-pending" />
        AI access keys need two-factor authentication (TOTP: Google Authenticator, Aegis, 1Password…).</p>
      {!setup ? (
        <button disabled={busy} onClick={() => run(async () => setSetup(await aiKeysApi.secondFactor.setup()))}
          className="px-3 py-1.5 rounded-lg bg-accent text-white hover:bg-accent-hover disabled:opacity-50">Set up two-factor authentication</button>
      ) : (
        <div className="rounded-lg border border-border p-3 space-y-2">
          <p className="text-text-secondary">Add this secret to your authenticator app (manual entry, TOTP, 6 digits, 30 s), or open the link on your phone:</p>
          <div className="flex gap-2">
            <code className="flex-1 rounded-md bg-bg-tertiary px-2 py-1.5 font-mono text-text-primary break-all">{setup.secret}</code>
            <button onClick={() => copy(setup.secret, 'Secret')} className="px-2 rounded-md border border-border text-text-muted"><Copy size={12} /></button>
          </div>
          <a href={setup.otpauthUri} className="text-accent underline break-all">{setup.otpauthUri}</a>
          <div className="flex items-center gap-2">
            <input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} maxLength={6} placeholder="code"
              className="w-24 rounded-md border border-border bg-bg-tertiary px-2 py-1 font-mono text-text-primary" />
            <button disabled={busy || code.length !== 6} onClick={() => run(async () => {
              await aiKeysApi.secondFactor.enable(code);
              toast.success('Two-factor authentication enabled');
              setSetup(null);
              onChange();
            })} className="px-3 py-1 rounded-md bg-accent text-white disabled:opacity-50">Confirm</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Profile: the user's AI access keys (hidden without the ai_keys:create permission). */
export function AiKeysSection() {
  const [grantable, setGrantable] = useState<AiKeyGrantable | null>(null);
  const [allowed, setAllowed] = useState<boolean | null>(null);
  const [keys, setKeys] = useState<AiAccessKey[]>([]);
  const [factor, setFactor] = useState<SecondFactorStatus | null>(null);
  const [editing, setEditing] = useState<AiAccessKey | 'new' | null>(null);
  const [created, setCreated] = useState<AiAccessKeyCreated | null>(null);
  const [showRevoked, setShowRevoked] = useState(false);

  const load = useCallback(async () => {
    try {
      const g = await aiKeysApi.grantable();
      setGrantable(g);
      setAllowed(true);
      const [k, f] = await Promise.all([aiKeysApi.list(), aiKeysApi.secondFactor.status()]);
      setKeys(k);
      setFactor(f);
    } catch (err) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status === 403) setAllowed(false);
      else toast.error(apiError(err, 'Failed to load AI access keys'));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (allowed === false || !grantable) return null;

  const stackName = (id: number) => grantable.stacks.find((s) => s.id === id)?.name ?? `#${id}`;
  const visible = keys.filter((k) => showRevoked || !k.revokedAt);

  const revoke = async (k: AiAccessKey) => {
    if (!confirm(`Revoke the key “${k.name}”? Agents using it lose access at once.`)) return;
    try { await aiKeysApi.revoke(k.id); toast.success('Key revoked'); await load(); } catch (err) { toast.error(apiError(err, 'Revoke failed')); }
  };

  return (
    <div className="rounded-xl border border-border bg-bg-secondary p-5 mb-6">
      <div className="flex items-center gap-2 mb-1">
        <Bot size={15} className="text-accent" />
        <h2 className="text-sm font-semibold text-text-primary">AI access keys (MCP)</h2>
        <button onClick={() => setEditing('new')} disabled={grantable.secondFactor === 'none'}
          className="ml-auto flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-lg bg-accent text-white hover:bg-accent-hover disabled:opacity-40">
          <Plus size={13} /> New key
        </button>
      </div>
      <p className="text-xs text-text-muted mb-3">
        An agent (Claude Code, Claude Desktop, claude.ai or any MCP client) uses Oblihub on your behalf through <code>{mcpUrl()}</code>, never with more rights than yours.
      </p>
      {factor && <div className="mb-4"><SecondFactorPanel status={factor} onChange={load} /></div>}
      <AiKeyApprovalsPanel factorLabel={grantable.secondFactor === 'obligate' ? 'Obligate code' : '2FA code'} />

      {visible.length === 0 ? (
        <p className="text-xs text-text-muted">No key.</p>
      ) : (
        <div className="space-y-2">
          {visible.map((k) => (
            <div key={k.id} className={`rounded-lg border border-border p-3 text-xs ${k.revokedAt ? 'opacity-50' : ''}`}>
              <div className="flex items-center gap-2">
                <span className="font-medium text-text-primary">{k.name}</span>
                <code className="text-text-muted">{k.prefix}…</code>
                {k.revokedAt && <span className="text-status-down">revoked ({k.revokedReason})</span>}
                {k.ipMissing && !k.revokedAt && <span className="text-status-pending">needs an allowed address</span>}
                {!k.revokedAt && (
                  <span className="ml-auto flex gap-1">
                    <button title="Edit" onClick={() => setEditing(k)} className="p-1 text-text-muted hover:text-text-primary"><Pencil size={13} /></button>
                    <button title="Revoke" onClick={() => revoke(k)} className="p-1 text-text-muted hover:text-status-down"><Trash2 size={13} /></button>
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-1 mt-1.5">
                {k.scopes.map((s) => (
                  <span key={s} title={k.inactiveScopes.includes(s) ? 'Inactive: you no longer hold this permission' : SCOPE_INFO[s].help}
                    className={`px-1.5 py-0.5 rounded ${k.inactiveScopes.includes(s) ? 'line-through bg-status-down/10 text-status-down' : 'bg-accent/10 text-accent'}`}>
                    {SCOPE_INFO[s].label}
                  </span>
                ))}
              </div>
              <div className="text-text-muted mt-1.5 space-y-0.5">
                <div>Stacks: {k.stackScope === 'all' ? 'every stack' : [...k.stackIds.map(stackName), ...(k.createdManagedStackIds.length ? [`${k.createdManagedStackIds.length} created`] : [])].join(', ') || 'only the ones it creates'}
                  {k.domains.length > 0 && <> · Domains: {k.domains.join(', ')}</>}{k.domainScope === 'all' && k.scopes.includes('proxy.manage') && <> · every domain</>}
                </div>
                <div>Approval before: {k.approvals.length ? k.approvals.join(', ') : 'nothing (deletion still)'} · Addresses: {k.allowedIps.length ? k.allowedIps.join(', ') : 'any'}</div>
                <div>Last used: {fmt(k.lastUsedAt)}{k.lastUsedIp ? ` from ${k.lastUsedIp}` : ''} · Expires: {k.expiresAt ? fmt(k.expiresAt) : 'never'} · Created {fmt(k.createdAt)}</div>
              </div>
            </div>
          ))}
        </div>
      )}
      {keys.some((k) => k.revokedAt) && (
        <label className="flex items-center gap-1.5 text-xs text-text-muted mt-2">
          <input type="checkbox" checked={showRevoked} onChange={(e) => setShowRevoked(e.target.checked)} /> Show revoked keys
        </label>
      )}

      {editing && (
        <AiKeyModal grantable={grantable} existing={editing === 'new' ? undefined : editing}
          onClose={() => setEditing(null)}
          onCreated={(c) => { setEditing(null); setCreated(c); void load(); }}
          onSaved={() => { setEditing(null); void load(); }} />
      )}
      {created && <CreatedDialog created={created} onClose={() => setCreated(null)} />}
    </div>
  );
}
