/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  async rewrites() {
    return [
      { source: '/api/health', destination: `${process.env.API_INTERNAL_URL || 'http://localhost:4000'}/health` },
      { source: '/api/v1/:path*', destination: `${process.env.API_INTERNAL_URL || 'http://localhost:4000'}/api/v1/:path*` },
    ];
  },
};

module.exports = nextConfig;
