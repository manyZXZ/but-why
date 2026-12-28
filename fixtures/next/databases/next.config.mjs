const driver = process.env.DRIVER ?? 'postgres';

export default {
  turbopack: { resolveAlias: { 'shop-db': `./lib/${driver}.js` } },
  serverExternalPackages: process.env.EXTERNAL === '1' ? [driver] : [],
  transpilePackages: process.env.BUNDLE === '1' ? [driver] : [],
};
