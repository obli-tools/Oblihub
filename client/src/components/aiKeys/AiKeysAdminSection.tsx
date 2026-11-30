import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Bot, Trash2, Save, History } from 'lucide-react';
import type { AiAccessKey, AiKeySettings } from '@oblihub/shared';
import { aiKeysApi, apiError, type AiKeyAuditRow } from '@/api/aiKeys.api';
import { SCOPE_INFO } from './AiKeyModal';

const fmt = (d: string | null) => (d ? new Date(d).toLocaleString() : '—');
const input = 'w-full rounded-lg border border-border bg-bg-tertiary px-3 py-2 text-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-accent';

/** Settings (admin): ban settings of the key surfaces, every active key, the audit. Bans are lifted in Bans. */
export function AiKeysAdminSection() {
  const [settings, setSettings] = useState<AiKeySettings | null>(null);
  const [neverBan, setNeverBan] = useState('');
  const [keys, setKeys] = useState<AiAccessKey[]>([]);
  const [audit, setAudit] = useState<AiKeyAuditRow[] | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const [s, k] = await Promise.all([aiKeysApi.admin.settings(), aiKeysApi.admin.keys()]);
      setSettings(s);
      setNeverBan(s.neverBan.join('\n'));
      setKeys(k);
    } catch (err) { toast.error(apiError(err, 'Failed to load AI access keys')); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (!settings) return null;

  const save = async () => {
    setSaving(true);
    try {
      const s = await aiKeysApi.admin.saveSettings({
        forceIpRestriction: settings.forceIpRestriction,
        maxFailures: settings.maxFailures,
        neverBan: neverBan.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean),
      });
      setSettings(s);
      setNeverBan(s.neverBan.join('\n'));
      toast.success('Saved');
    } catch (err) { toast.error(apiError(err, 'Save failed')); } finally { setSaving(false); }
  };

  const revoke = async (k: AiAccessKey) => {
    if (!confirm(`Revoke “${k.name}” of ${k.username}?`)) return;
    try { await aiKeysApi.admin.revoke(k.id); toast.success('Key revoked'); await load(); } catch (err) { toast.error(apiError(err, 'Revoke failed')); }
  };

  return (
    <div className="rounded-xl border border-border bg-bg-secondary p-5">
      <h2 className="text-sm font-semibold text-text-primary mb-1 flex items-center gap-2"><Bot size={15} className="text-accent" /> AI access keys (MCP)</h2>
      <p className="text-xs text-text-muted mb-4">
        Keys are created by each user in their profile (permission <code>ai_keys:create</code>). Addresses banned by the key surfaces appear in Bans (source “AI keys”), where they are lifted.
        When every active key carries addresses, any other address that touches <code>/mcp</code> or the key API is banned at once.
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-3">
        <label className="flex items-start gap-2 text-sm text-text-secondary">
          <input type="checkbox" className="mt-1" checked={settings.forceIpRestriction} onChange={(e) => setSettings({ ...settings, forceIpRestriction: e.target.checked })} />
          <span>Force an IP restriction<span className="block text-xs text-text-muted">Every key must carry an allowed address; open keys are refused until restricted.</span></span>
        </label>
        <label className="block">
          <span className="text-xs text-text-muted block mb-1">Failed attempts before a ban (1–100)</span>
          <input type="number" min={1} max={100} className={input} value={settings.maxFailures}
            onChange={(e) => setSettings({ ...settings, maxFailures: Number(e.target.value) })} />
        </label>
      </div>
      <label className="block mb-3">
        <span className="text-xs text-text-muted block mb-1">Never ban (IP / CIDR, one per line) — infrastructure addresses are never banned anyway</span>
        <textarea className={`${input} font-mono h-20`} value={neverBan} onChange={(e) => setNeverBan(e.target.value)} placeholder="203.0.113.0/24" />
      </label>
      <button onClick={save} disabled={saving}
        className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-accent text-white hover:bg-accent-hover disabled:opacity-50 mb-5">
        <Save size={14} /> {saving ? 'Saving…' : 'Save'}
      </button>

      <h3 className="text-xs font-semibold text-text-secondary mb-2">Active keys ({keys.length})</h3>
      {keys.length === 0 ? <p className="text-xs text-text-muted mb-4">No active key.</p> : (
        <div className="space-y-1.5 mb-4">
          {keys.map((k) => (
            <div key={k.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs">
              <span className="font-medium text-text-primary">{k.name}</span>
              <span className="text-text-muted">{k.username} · <code>{k.prefix}…</code></span>
              <span className="text-text-muted">{k.scopes.map((s) => SCOPE_INFO[s].label).join(', ')}</span>
              <span className="text-text-muted">· {k.stackScope === 'all' ? 'every stack' : `${k.stackIds.length + k.createdManagedStackIds.length} stack(s)`}</span>
              <span className="text-text-muted">· {k.allowedIps.length ? k.allowedIps.join(', ') : 'any address'}</span>
              <span className="text-text-muted">· used {fmt(k.lastUsedAt)}</span>
              <span className="ml-auto flex gap-1">
                <button title="Audit" onClick={async () => { try { setAudit(await aiKeysApi.admin.audit(k.id)); } catch (err) { toast.error(apiError(err, 'Failed')); } }} className="p-1 text-text-muted hover:text-text-primary"><History size={13} /></button>
                <button title="Revoke" onClick={() => revoke(k)} className="p-1 text-text-muted hover:text-status-down"><Trash2 size={13} /></button>
              </span>
            </div>
          ))}
        </div>
      )}

      <button onClick={async () => { try { setAudit(await aiKeysApi.admin.audit()); } catch (err) { toast.error(apiError(err, 'Failed')); } }}
        className="flex items-center gap-1.5 text-xs text-accent hover:underline"><History size={12} /> Show the latest key calls</button>
      {audit && (
        <div className="mt-2 max-h-72 overflow-y-auto rounded-lg border border-border">
          <table className="w-full text-[11px]">
            <thead className="text-text-muted sticky top-0 bg-bg-secondary"><tr><th className="text-left p-1.5">When</th><th className="text-left p-1.5">Key</th><th className="text-left p-1.5">Address</th><th className="text-left p-1.5">Action</th><th className="text-left p-1.5">Result</th></tr></thead>
            <tbody>
              {audit.map((a) => (
                <tr key={a.id} className="border-t border-border text-text-secondary">
                  <td className="p-1.5 whitespace-nowrap">{fmt(a.at)}</td>
                  <td className="p-1.5">{a.key_id ?? '—'}</td>
                  <td className="p-1.5 font-mono">{a.ip ?? '—'}</td>
                  <td className="p-1.5 font-mono break-all">{a.surface} {a.action}{a.target ? ` → ${a.target}` : ''}</td>
                  <td className={`p-1.5 ${a.outcome === 'ok' ? 'text-status-up' : a.outcome === 'approval' ? 'text-status-pending' : 'text-status-down'}`}>{a.outcome}{a.status ? ` ${a.status}` : ''}</td>
                </tr>
              ))}
              {audit.length === 0 && <tr><td colSpan={5} className="p-2 text-text-muted">Nothing yet.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
