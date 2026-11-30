import apiClient from './client';
import type { ApiResponse, AiAccessKey, AiAccessKeyCreated, AiAccessKeyInput, AiKeyGrantable, AiKeySettings, AiOAuthAuthorizeInfo } from '@oblihub/shared';

export interface SecondFactorStatus { factor: 'local' | 'obligate' | 'none'; localEnabled: boolean; pending: boolean }

export interface KeyApproval {
  id: number; keyId: number; keyName: string; userId: number;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'executed' | 'failed';
  category: string; method: string; path: string; summary: string; ip: string | null;
  createdAt: string; expiresAt: string; decidedAt: string | null; executedAt: string | null;
  result: { status?: number; body?: unknown } | null; error: string | null; body: unknown;
}

export interface AiKeyAuditRow {
  id: number; key_id: number | null; user_id: number | null; at: string; ip: string | null; surface: string;
  action: string; target: string | null; status: number | null; outcome: string; details: Record<string, unknown> | null;
}

export const aiKeysApi = {
  async list(): Promise<AiAccessKey[]> {
    return (await apiClient.get<ApiResponse<AiAccessKey[]>>('/ai-keys')).data.data!;
  },
  async grantable(): Promise<AiKeyGrantable> {
    return (await apiClient.get<ApiResponse<AiKeyGrantable>>('/ai-keys/grantable')).data.data!;
  },
  async create(input: AiAccessKeyInput): Promise<AiAccessKeyCreated> {
    return (await apiClient.post<ApiResponse<AiAccessKeyCreated>>('/ai-keys', input)).data.data!;
  },
  async update(id: number, input: AiAccessKeyInput): Promise<AiAccessKey> {
    return (await apiClient.patch<ApiResponse<AiAccessKey>>(`/ai-keys/${id}`, input)).data.data!;
  },
  async revoke(id: number): Promise<void> {
    await apiClient.delete(`/ai-keys/${id}`);
  },
  async audit(id: number): Promise<AiKeyAuditRow[]> {
    return (await apiClient.get<ApiResponse<AiKeyAuditRow[]>>(`/ai-keys/${id}/audit`)).data.data!;
  },

  approvals: {
    async list(status?: string): Promise<KeyApproval[]> {
      return (await apiClient.get<ApiResponse<KeyApproval[]>>(`/ai-keys/approvals${status ? `?status=${status}` : ''}`)).data.data!;
    },
    async approve(id: number, totpCode: string): Promise<KeyApproval> {
      return (await apiClient.post<ApiResponse<KeyApproval>>(`/ai-keys/approvals/${id}/approve`, { totpCode })).data.data!;
    },
    async reject(id: number): Promise<void> {
      await apiClient.post(`/ai-keys/approvals/${id}/reject`);
    },
  },

  secondFactor: {
    async status(): Promise<SecondFactorStatus> {
      return (await apiClient.get<ApiResponse<SecondFactorStatus>>('/ai-keys/second-factor')).data.data!;
    },
    async setup(): Promise<{ secret: string; otpauthUri: string }> {
      return (await apiClient.post<ApiResponse<{ secret: string; otpauthUri: string }>>('/ai-keys/second-factor/setup')).data.data!;
    },
    async enable(totpCode: string): Promise<void> {
      await apiClient.post('/ai-keys/second-factor/enable', { totpCode });
    },
    async disable(totpCode: string): Promise<{ revokedKeys: number }> {
      return (await apiClient.post<ApiResponse<{ revokedKeys: number }>>('/ai-keys/second-factor/disable', { totpCode })).data.data!;
    },
  },

  admin: {
    async keys(): Promise<AiAccessKey[]> {
      return (await apiClient.get<ApiResponse<AiAccessKey[]>>('/ai-keys/admin/keys')).data.data!;
    },
    async revoke(id: number): Promise<void> {
      await apiClient.delete(`/ai-keys/admin/keys/${id}`);
    },
    async settings(): Promise<AiKeySettings> {
      return (await apiClient.get<ApiResponse<AiKeySettings>>('/ai-keys/admin/settings')).data.data!;
    },
    async saveSettings(s: Partial<AiKeySettings>): Promise<AiKeySettings> {
      return (await apiClient.put<ApiResponse<AiKeySettings>>('/ai-keys/admin/settings', s)).data.data!;
    },
    async audit(keyId?: number): Promise<AiKeyAuditRow[]> {
      return (await apiClient.get<ApiResponse<AiKeyAuditRow[]>>(`/ai-keys/admin/audit${keyId ? `?keyId=${keyId}` : ''}`)).data.data!;
    },
  },
};

export const oauthApi = {
  /** What the consent page shows (`search`: the query string of /oauth/authorize). */
  async info(search: string): Promise<AiOAuthAuthorizeInfo> {
    return (await apiClient.get<ApiResponse<AiOAuthAuthorizeInfo>>(`/ai-keys/oauth/authorize${search}`)).data.data!;
  },
  /** Approve or deny: the URL to send the browser to (the client's callback). */
  async decide(params: Record<string, string>, approve: boolean): Promise<string> {
    return (await apiClient.post<ApiResponse<{ redirectUrl: string }>>('/ai-keys/oauth/authorize', { ...params, approve })).data.data!.redirectUrl;
  },
};

/** The server's error message of an axios failure. */
export function apiError(err: unknown, fallback: string): string {
  return (err as { response?: { data?: { error?: string } } })?.response?.data?.error || fallback;
}
