import { useEffect, useMemo, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { AlertTriangle, Check, Plug, ShieldCheck } from 'lucide-react';
import type { AiOAuthAuthorizeInfo } from '@oblihub/shared';
import { oauthApi } from '@/api/aiKeys.api';
import { useAuthStore } from '@/store/authStore';
import { SCOPE_INFO } from '@/components/aiKeys/AiKeyModal';
import { clearOAuthReturn, rememberOAuthReturn } from '@/utils/oauthReturn';

// /oauth/authorize — consent page of a Claude connector (server: services/aiKeys/oauth.ts). Claude
// sends the owner here from « Connect »; signed out → login, then back here (utils/oauthReturn).
// Approving lets the client use the connector: its rights and perimeter, within the owner's own.

type ApiErr = { response?: { data?: { error?: string } } };
const message = (err: unknown, fallback: string) => (err as ApiErr).response?.data?.error || fallback;

export function OAuthAuthorizePage() {
  const location = useLocation();
  const { user, isInitialized } = useAuthStore();
  const [info, setInfo] = useState<AiOAuthAuthorizeInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null);
  const params = useMemo(() => Object.fromEntries(new URLSearchParams(location.search)), [location.search]);

  useEffect(() => {
    if (!user) return;
    clearOAuthReturn();
    oauthApi.info(location.search)
      .then(setInfo)
      .catch((err) => setError(message(err, 'The authorization request could not be read.')));
  }, [user, location.search]);

  if (!isInitialized) {
    return <div className="flex h-screen items-center justify-center bg-bg-primary"><div className="h-8 w-8 animate-spin rounded-full border-2 border-accent border-t-transparent" /></div>;
  }
  if (!user) {
    rememberOAuthReturn(`${location.pathname}${location.search}`);
    return <Navigate to="/login" replace />;
  }

  const decide = async (approve: boolean) => {
    setBusy(approve ? 'approve' : 'deny');
    try {
      window.location.assign(await oauthApi.decide(params, approve));
    } catch (err) {
      setError(message(err, 'The authorization failed.'));
      setBusy(null);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-bg-primary p-4">
      <div className="w-full max-w-md space-y-6">
        <h1 className="text-center text-lg font-semibold text-text-primary">Connect an application to Oblihub</h1>
        <div className="space-y-4 rounded-xl border border-border bg-bg-secondary p-5">
          {error ? (
            <p className="flex items-start gap-2 text-sm text-status-down"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{error}</p>
          ) : !info ? (
            <div className="flex justify-center p-6"><div className="h-6 w-6 animate-spin rounded-full border-2 border-accent border-t-transparent" /></div>
          ) : (
            <>
              <div className="flex items-start gap-3">
                <Plug className="mt-0.5 h-5 w-5 shrink-0 text-accent" />
                <p className="text-sm text-text-primary"><b>{info.redirectHost}</b> asks to use the connector « {info.connector.name} ».</p>
              </div>
              <div>
                <div className="mb-1.5 text-[11px] uppercase tracking-[0.12em] text-text-muted">It will be able to</div>
                <ul className="space-y-1">
                  {info.connector.scopes.map((s) => (
                    <li key={s} className="flex items-start gap-2 text-sm text-text-secondary"><Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-status-up" />{SCOPE_INFO[s].label} — <span className="text-xs text-text-muted">{SCOPE_INFO[s].help}</span></li>
                  ))}
                </ul>
              </div>
              <div>
                <div className="mb-1.5 text-[11px] uppercase tracking-[0.12em] text-text-muted">On</div>
                <p className="text-sm text-text-secondary">
                  {info.connector.stackScope === 'all' ? 'Every stack you can see' : info.connector.stackNames.join(', ') || 'Only the stacks it creates'}
                  {info.connector.domains.length > 0 && <> · domains {info.connector.domains.join(', ')}</>}
                  {info.connector.domainScope === 'all' && info.connector.scopes.includes('proxy.manage') && <> · every domain</>}
                </p>
                <p className="mt-1 text-xs text-text-muted">Waits for your approval: {[...info.connector.approvals, 'deletions'].join(', ')}</p>
                {info.connector.allowedIps.length > 0 && <p className="mt-1 text-xs text-text-muted">From: {info.connector.allowedIps.join(', ')}</p>}
              </div>
              <p className="flex items-start gap-2 rounded-lg bg-accent/5 p-2.5 text-[11px] text-text-secondary">
                <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
                It acts as you ({user.displayName || user.username}), never beyond your own rights; protected actions still wait for your 2FA approval. End it at any time by revoking the connector in your profile.
              </p>
              <div className="flex justify-end gap-2">
                <button disabled={busy !== null} onClick={() => void decide(false)} className="px-4 py-2 text-sm rounded-lg border border-border text-text-secondary hover:text-text-primary disabled:opacity-50">{busy === 'deny' ? '…' : 'Deny'}</button>
                <button disabled={busy !== null} onClick={() => void decide(true)} className="px-4 py-2 text-sm font-medium rounded-lg bg-accent text-white hover:bg-accent-hover disabled:opacity-50">{busy === 'approve' ? '…' : 'Authorize'}</button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
