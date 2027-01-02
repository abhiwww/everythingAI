/**
 * Auth context — manages the JWT session, current user, and sign-in state.
 *
 * The short-lived access token and the rotating refresh token are persisted in
 * the device keychain (expo-secure-store), never in AsyncStorage. The API
 * client notifies this context whenever tokens rotate so storage stays in sync,
 * and a revoked/expired refresh token signs the user out.
 */

import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { api, getRefreshToken, refreshAccessToken, setAuthListeners, setSessionTokens } from '../api';

const ACCESS_TOKEN_KEY = 'shopora_access_token';
const REFRESH_TOKEN_KEY = 'shopora_refresh_token';
const LEGACY_TOKEN_KEY = 'everyday_ai_token';

const STORE_OPTIONS = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

type User = {
  id: string;
  email: string | null;
  phone?: string | null;
  role: 'customer' | 'provider' | 'admin' | 'support';
};

type AuthContextType = {
  user: User | null;
  token: string | null;
  isLoading: boolean;
  signIn: (token: string, user: User, refreshToken?: string | null) => void;
  signOut: () => Promise<void>;
  restoreToken: () => Promise<void>;
};

const AuthContext = createContext<AuthContextType | undefined>(undefined);

async function isStoreAvailable(): Promise<boolean> {
  try {
    return await SecureStore.isAvailableAsync();
  } catch {
    return false;
  }
}

async function persistTokens(accessToken: string | null, refreshToken: string | null): Promise<void> {
  if (!(await isStoreAvailable())) return;
  try {
    if (accessToken) await SecureStore.setItemAsync(ACCESS_TOKEN_KEY, accessToken, STORE_OPTIONS);
    else await SecureStore.deleteItemAsync(ACCESS_TOKEN_KEY);
    if (refreshToken) await SecureStore.setItemAsync(REFRESH_TOKEN_KEY, refreshToken, STORE_OPTIONS);
    else await SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY);
  } catch {
    // Keychain unavailable (e.g. web) — the session simply won't survive a restart.
  }
}

async function readStoredTokens(): Promise<{ accessToken: string | null; refreshToken: string | null }> {
  if (!(await isStoreAvailable())) return { accessToken: null, refreshToken: null };
  try {
    const [accessToken, refreshToken] = await Promise.all([
      SecureStore.getItemAsync(ACCESS_TOKEN_KEY),
      SecureStore.getItemAsync(REFRESH_TOKEN_KEY),
    ]);
    return { accessToken, refreshToken };
  } catch {
    return { accessToken: null, refreshToken: null };
  }
}

async function clearStoredTokens(): Promise<void> {
  await persistTokens(null, null);
}

async function registerPushDeviceIfPossible(): Promise<void> {
  try {
    if (!Notifications || typeof Notifications.requestPermissionsAsync !== 'function') return;
    const existing = await Notifications.getPermissionsAsync().catch(() => null);
    const status = existing?.status === 'granted'
      ? existing
      : await Notifications.requestPermissionsAsync().catch(() => null);
    if (!status || status.status !== 'granted') return;
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync('default', {
        name: 'ShoporA updates',
        importance: Notifications.AndroidImportance.DEFAULT,
      }).catch(() => undefined);
    }
    const projectId = Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
    const tokenResult = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined).catch(() => null);
    const expoToken = tokenResult?.data;
    if (expoToken) {
      await api.notifications.registerDevice({
        provider: 'expo',
        token: expoToken,
        platform: Platform.OS,
      }).catch(() => undefined);
    }
  } catch {
    // Push registration is best-effort; in-app notifications remain available.
  }
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [token, setTokenState] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  // Keep the keychain and React state in sync with token rotation in the API client.
  useEffect(() => {
    setAuthListeners({
      onTokensUpdated: (accessToken, nextRefreshToken) => {
        setTokenState(accessToken);
        if (!accessToken) setUser(null);
        void persistTokens(accessToken, nextRefreshToken);
      },
      onSessionExpired: () => {
        setTokenState(null);
        setUser(null);
        void clearStoredTokens();
      },
    });
    return () => setAuthListeners({ onTokensUpdated: null, onSessionExpired: null });
  }, []);

  const restoreToken = useCallback(async () => {
    try {
      // Drop the pre-hardening AsyncStorage token if an older build left one behind.
      try {
        await AsyncStorage.removeItem(LEGACY_TOKEN_KEY);
      } catch {
        // ignore
      }

      const { accessToken, refreshToken } = await readStoredTokens();
      if (!accessToken && !refreshToken) return;

      setSessionTokens(accessToken, refreshToken);
      setTokenState(accessToken);

      const res = await api.auth.me();
      if (res.ok) {
        const data = await res.json();
        setUser(data.user as User);
        void registerPushDeviceIfPossible();
        return;
      }
      if (res.status === 401 || res.status === 403) {
        // apiRequest already tried one refresh; try once explicitly in case the
        // stored access token was simply past its short lifetime.
        if (refreshToken && getRefreshToken()) {
          const refreshed = await refreshAccessToken();
          if (refreshed) {
            const retry = await api.auth.me();
            if (retry.ok) {
              const data = await retry.json();
              setUser(data.user as User);
              void registerPushDeviceIfPossible();
              return;
            }
          }
        }
        if (!getRefreshToken()) {
          setTokenState(null);
          setUser(null);
          await clearStoredTokens();
        }
      }
    } catch {
      // Offline or store failure — the user will see the sign-in screen.
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    restoreToken();
  }, [restoreToken]);

  const signIn = useCallback((t: string, u: User, refreshToken?: string | null) => {
    const nextRefresh = refreshToken ?? getRefreshToken();
    setSessionTokens(t, nextRefresh);
    setTokenState(t);
    setUser(u);
    void persistTokens(t, nextRefresh);
    void registerPushDeviceIfPossible();
  }, []);

  const signOut = useCallback(async () => {
    await api.auth.logout();
    setTokenState(null);
    setUser(null);
    await clearStoredTokens();
  }, []);

  return (
    <AuthContext.Provider value={{ user, token, isLoading, signIn, signOut, restoreToken }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
};
