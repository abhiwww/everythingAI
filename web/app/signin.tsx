'use client';

import { useState } from 'react';
import { api, setToken } from '@/app/lib/api';
import { CaptchaWidget } from '@/components/CaptchaWidget';

interface SignInProps {
  onLogin: (token: string) => void;
}

export function SignIn({ onLogin }: SignInProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<'customer' | 'provider'>('customer');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [captchaToken, setCaptchaToken] = useState('');

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const res = await api.auth.login({ email: email.trim(), password });
      if (res.ok) {
        const data = await res.json();
        setToken(data.token);
        onLogin(data.token);
      } else {
        const err = await res.json();
        setError(err.message || 'Login failed');
      }
    } catch {
      setError('Could not reach ShoporA. Check your connection and try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRegister = async (e: React.MouseEvent) => {
    e.preventDefault();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError('Enter a valid email address.');
      return;
    }
    if (password.length < 8 || new TextEncoder().encode(password).length > 72) {
      setError('Use at least 8 characters and no more than 72 bytes for your password.');
      return;
    }
    setError('');
    setSubmitting(true);
    try {
      const res = await api.auth.register({
        email: email.trim(),
        password,
        role,
        ...(captchaToken ? { captchaToken } : {}),
      });
      if (res.ok) {
        const data = await res.json();
        setToken(data.token);
        onLogin(data.token);
      } else {
        const err = await res.json();
        setError(err.message || 'Registration failed');
      }
    } catch {
      setError('Could not reach ShoporA. Check your connection and try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex items-center justify-center">
      <div className="w-full max-w-md p-8 bg-white rounded-2xl border border-slate-200 shadow-sm">
        <h1 className="text-2xl font-bold text-slate-900">Welcome to ShoporA</h1>
        <small className="block mb-3 text-emerald-800">built by BuildorA</small>
        <p className="text-sm text-slate-600 mb-6">
          Sign in or create an account. Use at least 8 characters for a new password.
        </p>

        <form onSubmit={handleLogin} className="space-y-3">
          <label className="label" htmlFor="signin-email">Email</label>
          <input
            className="input"
            type="email" id="signin-email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          <label className="label" htmlFor="signin-password">Password</label>
          <input
            className="input"
            type="password" id="signin-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <label className="label" htmlFor="signin-role">Initial role · you can also find work later</label>
          <select id="signin-role"
            className="input"
            value={role}
            onChange={(e) => setRole(e.target.value as 'customer' | 'provider')}
          >
            <option value="customer">Customer</option>
            <option value="provider">Provider</option>
          </select>
          <button
            type="submit"
            className="btn-primary w-full"
            disabled={submitting}
          >
            {submitting ? 'Signing in…' : 'Sign in'}
          </button>
        </form>

        <p className="mt-4 text-center text-xs text-slate-500">
          Don&apos;t have an account?
        </p>
        <CaptchaWidget onToken={setCaptchaToken} />
        <button
          type="button"
          onClick={handleRegister}
          className="w-full py-2.5 rounded-xl font-medium text-slate-900 bg-white border border-slate-300 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          disabled={submitting}
        >
          {submitting ? 'Creating account…' : 'Register'}
        </button>

        {error && (
          <div role="alert" className="mt-3 p-2 rounded text-sm text-rose-700 bg-rose-50 border border-rose-100">
            {error}
          </div>
        )}
        <p className="mt-4 text-[11px] text-slate-400 text-center">
          Requests connect you with people. No payments are taken here.
        </p>
      </div>
    </div>
  );
}
