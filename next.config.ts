import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: '**' },
      { protocol: 'http', hostname: '**' },
    ],
    qualities: [75],
    // Publishers' picture URLs do not change, and each first conversion makes a
    // reader wait, so converted copies are kept for 31 days in few sizes.
    minimumCacheTTL: 60 * 60 * 24 * 31,
    deviceSizes: [640, 828, 1200, 1920],
    imageSizes: [128, 256, 384],
  },
  serverExternalPackages: ['rss-parser'],
}

export default nextConfig
