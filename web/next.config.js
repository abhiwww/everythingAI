async function apiOrigin() {
  if (process.env.API_INTERNAL_URL) return process.env.API_INTERNAL_URL;
  const primary = 'http://localhost:4000';
  if (process.env.NODE_ENV !== 'development') return primary;
  // The original demo also passes /health, but lacks the marketplace routes.
  for (const origin of [primary, 'http://localhost:4010']) {
    try {
      const response = await fetch(`${origin}/api/v1/market/options`, {
        signal: AbortSignal.timeout(1500),
      });
      if (response.ok && Array.isArray((await response.json()).categories)) return origin;
    } catch {
      // The API may not have started yet.
    }
  }
  return primary;
}

/** @type {import('next').NextConfig} */
const isDev = process.env.NODE_ENV === 'development';
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' https://checkout.razorpay.com https://challenges.cloudflare.com${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  `connect-src 'self' ws: wss: https://checkout.razorpay.com https://api.razorpay.com https://challenges.cloudflare.com${isDev ? ' http: https:' : ''}`,
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

const nextConfig = {
  reactStrictMode: true,
  devIndicators: false,
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'Content-Security-Policy', value: contentSecurityPolicy },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'geolocation=(self), camera=(), microphone=()' },
          { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
        ],
      },
    ];
  },
  async rewrites() {
    const origin = await apiOrigin();
    return [
      { source: '/api/health', destination: `${origin}/health` },
      { source: '/api/v1/:path*', destination: `${origin}/api/v1/:path*` },
    ];
  },
};

module.exports = nextConfig;
