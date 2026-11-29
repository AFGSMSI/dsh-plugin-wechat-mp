import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts'],
  platform: 'node',
  format: 'esm',
  outDir: 'lib',
  outExtensions: () => ({ js: '.js', dts: '.d.ts' }),
  // The host owns these instances: a second copy of `cordis` or the IM core would break the plugin contract.
  deps: {
    neverBundle: [
      '@deepseek-ai/cordis',
      '@deepseek-ai/cordis-plugin-http',
      '@deepseek-ai/cordis-plugin-im-core',
      '@deepseek-ai/satori-element',
      '@deepseek-ai/schemastery',
    ],
  },
  dts: true,
  sourcemap: true,
  clean: true,
})
