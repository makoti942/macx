/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ['@deriv/core'],
  experimental: {
    agentUpgrade: 'security',
  },
  // This repo is not an AI-agent workspace; avoid generating an AGENTS.md on
  // every dev server start.
  agentRules: false,
  // SmartCharts lazy-loads an un-hashed Flutter bundle from /chart. A cached
  // main.dart.js from an older deployment can mismatch the new loader and
  // throw opaque Dart errors (blank chart, `Invalid argument`), so revalidate
  // these assets on every navigation.
  async headers() {
    return [
      {
        source: '/chart/:path*',
        headers: [{ key: 'Cache-Control', value: 'public, max-age=0, must-revalidate' }],
      },
    ];
  },
}

module.exports = nextConfig
