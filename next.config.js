/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ['@deriv/core'],
  experimental: {
    agentUpgrade: 'security',
  },
}

module.exports = nextConfig
