//@ts-check

const { composePlugins, withNx } = require('@nx/next');

/**
 * @type {import('@nx/next/plugins/with-nx').WithNxOptions}
 **/
const nextConfig = {
  nx: {},
  poweredByHeader: false,
  productionBrowserSourceMaps: false,
  compiler: {
    removeConsole: process.env.NODE_ENV === 'production' ? { exclude: ['error', 'warn'] } : false,
  },
  transpilePackages: ['@jaw.id/ui'],
  experimental: {
    optimizePackageImports: ['lucide-react'],
  },
};

const plugins = [withNx];

module.exports = composePlugins(...plugins)(nextConfig);
