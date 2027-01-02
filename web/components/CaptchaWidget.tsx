'use client';

import { useEffect, useRef } from 'react';

/**
 * Minimal Cloudflare Turnstile widget.
 *
 * Rendered only when NEXT_PUBLIC_CAPTCHA_SITE_KEY is configured. The server
 * verifies tokens for /register and /otp/request whenever a CAPTCHA provider
 * is configured; mobile/native clients can omit the site key because the
 * backend accepts requests without a widget only in non-production/test mode.
 */
export function CaptchaWidget({ onToken }: { onToken: (token: string) => void }) {
  const siteKey = process.env.NEXT_PUBLIC_CAPTCHA_SITE_KEY;
  const ref = useRef<HTMLDivElement | null>(null);
  const callbackRef = useRef(onToken);
  callbackRef.current = onToken;

  useEffect(() => {
    if (!siteKey || !ref.current) return;
    let widgetId = '';
    let cancelled = false;

    const render = () => {
      const turnstile = (window as any).turnstile;
      if (!turnstile || !ref.current || cancelled) return;
      widgetId = turnstile.render(ref.current, {
        sitekey: siteKey,
        callback: (token: string) => callbackRef.current(token),
        'error-callback': () => callbackRef.current(''),
        'expired-callback': () => callbackRef.current(''),
      });
    };

    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://challenges.cloudflare.com/turnstile/v0/api.js"]',
    );
    if (existing) {
      render();
    } else {
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
      script.async = true;
      script.defer = true;
      script.onload = render;
      document.head.appendChild(script);
    }
    return () => {
      cancelled = true;
      const turnstile = (window as any).turnstile;
      if (widgetId && turnstile?.remove) {
        try { turnstile.remove(widgetId); } catch { /* already removed */ }
      }
    };
  }, [siteKey]);

  if (!siteKey) return null;
  return <div ref={ref} className="cf-turnstile" data-sitekey={siteKey} />;
}
