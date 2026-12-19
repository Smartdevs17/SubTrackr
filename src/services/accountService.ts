import { apiClient } from './network/apiClient';
import { useAuthStore, type AuthUser } from '../store/authStore';
import { useNotificationPreferencesStore } from '../store/notificationPreferencesStore';
import { useUserStore } from '../store/userStore';
import type { Subscription } from '../types/subscription';

interface ApiEnvelope<T> {
  success: boolean;
  data?: T;
  error?: { message?: string };
}

interface AccountUser extends AuthUser {
  name: string;
  region: string;
  emailRemindersEnabled: boolean;
}

interface AuthResult {
  user: AccountUser;
  token: string;
}

function authHeaders(): Record<string, string> {
  const token = useAuthStore.getState().token;
  if (!token) throw new Error('Sign in is required for this action.');
  return { Authorization: `Bearer ${token}` };
}

function responseData<T>(response: {
  ok: boolean;
  status: number;
  data: ApiEnvelope<T>;
}): T {
  if (response.status === 401 && useAuthStore.getState().isAuthenticated) {
    useAuthStore.getState().signOut();
    useUserStore.getState().setUser(null);
    useNotificationPreferencesStore
      .getState()
      .updatePreferences({ emailRemindersEnabled: false });
  }
  if (!response.ok || !response.data?.success || response.data.data === undefined) {
    throw new Error(
      response.data?.error?.message ?? `Account request failed (${response.status}).`
    );
  }
  return response.data.data;
}

async function authenticate(path: string, credentials: {
  email: string;
  password: string;
  name?: string;
  region?: string;
}): Promise<AccountUser> {
  const response = await apiClient.post<ApiEnvelope<AuthResult>>(path, credentials);
  const result = responseData(response);
  useAuthStore.getState().signIn(result.token, result.user);
  return result.user;
}

export const accountService = {
  async register(email: string, name: string, password: string, region = 'GLOBAL') {
    const response = await apiClient.post<
      ApiEnvelope<{ email: string; verificationRequired: boolean }>
    >('/api/v1/auth/register', { email, name, password, region });
    return responseData(response);
  },

  signIn(email: string, password: string) {
    return authenticate('/api/v1/auth/login', { email, password });
  },

  async verifyEmail(token: string): Promise<void> {
    const response = await apiClient.post<ApiEnvelope<{ verified: boolean }>>(
      '/api/v1/auth/verify-email',
      { token }
    );
    responseData(response);
  },

  async resendVerification(email: string): Promise<void> {
    const response = await apiClient.post<ApiEnvelope<{ message: string }>>(
      '/api/v1/auth/resend-verification',
      { email }
    );
    responseData(response);
  },

  async syncSubscriptions(subscriptions: Subscription[]): Promise<Subscription[]> {
    const response = await apiClient.put<ApiEnvelope<{ subscriptions: Subscription[] }>>(
      '/api/v1/account/subscriptions',
      { subscriptions },
      { headers: authHeaders() }
    );
    return responseData(response).subscriptions;
  },

  async previewAdjustment(subscriptionId: string, newPrice: number): Promise<{
    subscriptionId: string;
    currency: string;
    amount: number;
    isCredit: boolean;
    remainingDays: number;
    paymentProcessed: false;
  }> {
    const response = await apiClient.post<
      ApiEnvelope<{
        subscriptionId: string;
        currency: string;
        amount: number;
        isCredit: boolean;
        remainingDays: number;
        paymentProcessed: false;
      }>
    >(
      `/api/v1/account/subscriptions/${encodeURIComponent(subscriptionId)}/adjustment-preview`,
      { newPrice },
      { headers: authHeaders() }
    );
    return responseData(response);
  },

  async createGuestLink(subscriptionId: string, region: string): Promise<{
    id: string;
    url: string;
    expiresAt: string;
  }> {
    const response = await apiClient.post<
      ApiEnvelope<{ id: string; url: string; expiresAt: string }>
    >(
      '/api/v1/account/guest-links',
      { subscriptionId, region },
      { headers: authHeaders() }
    );
    return responseData(response);
  },

  async listGuestLinks(subscriptionId: string): Promise<
    Array<{
      id: string;
      subscriptionId: string;
      region: string;
      expiresAt: string;
      revokedAt: string | null;
    }>
  > {
    const response = await apiClient.get<
      ApiEnvelope<{
        links: Array<{
          id: string;
          subscriptionId: string;
          region: string;
          expiresAt: string;
          revokedAt: string | null;
        }>;
      }>
    >(`/api/v1/account/guest-links?subscriptionId=${encodeURIComponent(subscriptionId)}`, {
      headers: authHeaders(),
    });
    return responseData(response).links;
  },

  async revokeGuestLink(id: string): Promise<void> {
    const response = await apiClient.request<ApiEnvelope<{ revoked: boolean }>>(
      `/api/v1/account/guest-links/${encodeURIComponent(id)}`,
      { method: 'DELETE', headers: authHeaders() }
    );
    responseData(response);
  },

  async updateEmailReminderPreference(enabled: boolean, region?: string): Promise<AccountUser> {
    const response = await apiClient.request<ApiEnvelope<{ user: AccountUser }>>(
      '/api/v1/account/preferences',
      {
        method: 'PATCH',
        headers: authHeaders(),
        body: { emailRemindersEnabled: enabled, ...(region ? { region } : {}) },
      }
    );
    return responseData(response).user;
  },
};
