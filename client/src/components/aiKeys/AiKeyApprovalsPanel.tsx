import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { ShieldAlert, Check, X, ChevronDown, ChevronRight } from 'lucide-react';
import { useSocket } from '@/hooks/useSocket';
import { aiKeysApi, apiError, type KeyApproval } from '@/api/aiKeys.api';

const fmt = (d: string | null) => (d ? new Date(d).toLocaleString() : '—');
const STATUS_CLS: Record<KeyApproval['status'], string> = {
  pending: 'text-status-pending', approved: 'text-accent', executed: 'text-status-up', failed: 'text-status-down', rejected: 'text-text-muted', expired: 'text-text-muted',
};

function Body({ body }: { body: unknown }) {
  if (body == null) return null;
  const o = body as Record<string, unknown>;
  // Long text fields (compose, .env, command) shown as blocks, the rest as JSON.
  const blocks = Object.entries(o).filter(([, v]) => typeof v === 'string' && (v as string).includes('\n'));
  const rest = Object.fromEntries(Object.entries(o).filter(([, v]) => !(typeof v === 'string' && (v as string).includes('\n'))));
  return (
    <div className="space-y-2 mt-2">
      {Object.keys(rest).length > 0 && <pre className="rounded-md bg-bg-tertiary p-2 text-[11px] text-text-primary whitespace-pre-wrap break-all">{JSON.stringify(rest, null, 2)}</pre>}
      {blocks.map(([k, v]) => (
        <div key={k}>
          <span className="text-[11px] text-text-muted">{k}</span>
          <pre className="rounded-md bg-bg-tertiary p-2 text-[11px] text-text-primary whitespace-pre-wrap break-all max-h-64 overflow-y-auto">{v as string}</pre>
        </div>
      ))}
    </div>
  );
}

/** The approval requests of the user's AI keys: approve with a fresh second factor, or refuse. */
export function AiKeyApprovalsPanel({ factorLabel }: { factorLabel: string }) {
  const socket = useSocket();
  const [items, setItems] = useState<KeyApproval[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const [codes, setCodes] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState<number | null>(null);
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    try { setItems(await aiKeysApi.approvals.list()); } catch { /* the section shows nothing */ }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const onApproval = () => { void load(); };
    socket.on('AI_KEY_APPROVAL', onApproval);
    return () => { socket.off('AI_KEY_APPROVAL', onApproval); };
  }, [socket, load]);

  const pending = items.filter((a) => a.status === 'pending');
  const shown = showAll ? items : pending;

  const approve = async (a: KeyApproval) => {
    setBusy(a.id);
    try {
      const r = await aiKeysApi.approvals.approve(a.id, codes[a.id] ?? '');
      if (r.status === 'executed') toast.success(`Approved and run (#${a.id})`);
      else toast.error(`Approved, but the action failed: ${r.error ?? 'error'}`);
      await load();
    } catch (err) { toast.error(apiError(err, 'Approval failed')); } finally { setBusy(null); setCodes((c) => ({ ...c, [a.id]: '' })); }
  };
  const reject = async (a: KeyApproval) => {
    setBusy(a.id);
    try { await aiKeysApi.approvals.reject(a.id); toast.success('Refused'); await load(); } catch (err) { toast.error(apiError(err, 'Failed')); } finally { setBusy(null); }
  };

  if (items.length === 0) return null;
  return (
    <div id="ai-approvals" className="rounded-lg border border-status-pending/40 p-3 mb-4">
      <div className="flex items-center gap-2 mb-2">
        <ShieldAlert size={14} className="text-status-pending" />
        <span className="text-xs font-semibold text-text-primary">Approval requests ({pending.length} pending)</span>
        <label className="ml-auto flex items-center gap-1 text-[11px] text-text-muted">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> history
        </label>
      </div>
      {shown.length === 0 && <p className="text-xs text-text-muted">Nothing waiting.</p>}
      <div className="space-y-2">
        {shown.map((a) => (
          <div key={a.id} className="rounded-md border border-border p-2 text-xs">
            <button className="flex w-full items-start gap-1.5 text-left" onClick={() => setOpen(open === a.id ? null : a.id)}>
              {open === a.id ? <ChevronDown size={13} className="mt-0.5" /> : <ChevronRight size={13} className="mt-0.5" />}
              <span className="flex-1">
                <span className="font-medium text-text-primary">#{a.id} · {a.keyName}</span>{' '}
                <span className={STATUS_CLS[a.status]}>{a.status}</span>
                <span className="block text-text-secondary break-all">{a.summary}</span>
                <span className="block text-text-muted">{a.category} · from {a.ip ?? '?'} · {fmt(a.createdAt)}{a.status === 'pending' ? ` · expires ${fmt(a.expiresAt)}` : ''}</span>
              </span>
            </button>
            {open === a.id && (
              <div className="pl-5">
                <code className="text-[11px] text-text-muted">{a.method} /api{a.path}</code>
                <Body body={a.body} />
                {a.error && <p className="text-status-down mt-1">{a.error}</p>}
                {a.result && a.status !== 'pending' && (
                  <pre className="rounded-md bg-bg-tertiary p-2 mt-2 text-[11px] text-text-secondary whitespace-pre-wrap break-all max-h-48 overflow-y-auto">{JSON.stringify(a.result, null, 2)}</pre>
                )}
              </div>
            )}
            {a.status === 'pending' && (
              <div className="flex flex-wrap items-center gap-2 mt-2 pl-5">
                <input value={codes[a.id] ?? ''} maxLength={6} inputMode="numeric" placeholder={factorLabel}
                  onChange={(e) => setCodes((c) => ({ ...c, [a.id]: e.target.value.replace(/\D/g, '') }))}
                  className="w-28 rounded-md border border-border bg-bg-tertiary px-2 py-1 font-mono text-text-primary" />
                <button disabled={busy === a.id || (codes[a.id] ?? '').length !== 6} onClick={() => approve(a)}
                  className="flex items-center gap-1 px-2 py-1 rounded-md bg-accent text-white disabled:opacity-40"><Check size={12} /> Approve and run</button>
                <button disabled={busy === a.id} onClick={() => reject(a)}
                  className="flex items-center gap-1 px-2 py-1 rounded-md border border-border text-text-secondary hover:text-status-down"><X size={12} /> Refuse</button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
