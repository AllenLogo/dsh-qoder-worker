import { defineConfig } from 'tsdown'
import { readFile } from 'node:fs/promises'
import { basename, dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transform } from 'lightningcss'

const __dirname = dirname(fileURLToPath(import.meta.url))

const pluginId = 'dsh-qoder-worker'
const cssVirtualPrefix = '\0dsh-css:'
const cssVirtualSuffix = '.mjs'

function cssModuleSource(fileId, css, classMap) {
  // Use the source-root-relative path in the diagnostic comment so built artifacts
  // never embed the builder machine's checkout path.
  const displayId = relative(__dirname, fileId).split(sep).join('/')
  const tagId = `${pluginId}/${basename(fileId)}`
  return [
    `const css = ${JSON.stringify(css)};`,
    `const tagId = ${JSON.stringify(tagId)};`,
    'if (typeof document !== \'undefined\' && document.querySelector(\'style[data-plugin-css=\' + JSON.stringify(tagId) + \']\') === null) {',
    '  const tag = document.createElement(\'style\');',
    `  tag.dataset.plugin = ${JSON.stringify(pluginId)};`,
    '  tag.dataset.pluginCss = tagId;',
    '  tag.textContent = css;',
    '  document.head.appendChild(tag);',
    '}',
    `export default ${JSON.stringify(classMap)};`,
  ].join('\n')
}

const cssVirtualFiles = new Map()

const cssModules = {
  name: 'dsh-css-modules-inline',
  resolveId(source, importer) {
    if (!source.endsWith('.module.css')) return null
    const fileId = importer === undefined ? source : resolve(dirname(importer), source)
    // Key the virtual module by a project-relative id: an absolute id would be
    // embedded verbatim as a region comment in the published client bundle.
    const relativeId = relative(__dirname, fileId).split(sep).join('/')
    cssVirtualFiles.set(relativeId, fileId)
    return cssVirtualPrefix + relativeId + cssVirtualSuffix
  },
  async load(virtualId) {
    if (!virtualId.startsWith(cssVirtualPrefix)) return null
    const relativeId = virtualId.slice(cssVirtualPrefix.length, -cssVirtualSuffix.length)
    const fileId = cssVirtualFiles.get(relativeId) ?? resolve(__dirname, relativeId)
    this.addWatchFile(fileId)
    const source = await readFile(fileId)
    const { code, exports: cssExports } = transform({
      filename: relativeId,
      code: source,
      cssModules: { pattern: '[hash]_[local]' },
      minify: true,
    })
    const classMap = {}
    for (const [local, value] of Object.entries(cssExports ?? {}).sort(([left], [right]) => left.localeCompare(right))) {
      classMap[local] = value.name
    }
    return cssModuleSource(relativeId, code.toString(), classMap)
  },
}

const inlineSvg = {
  name: 'qoder-inline-svg',
  async load(id) {
    if (!id.endsWith('.svg')) return null
    this.addWatchFile(id)
    return `export default ${JSON.stringify(await readFile(id, 'utf8'))};`
  },
}

const external = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-credentials',
  '@deepseek-ai/dsh-invariants',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-settings',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/schemastery',
]

// SessionId is an identity helper from /types; permit only it and its stateless
// brand helper to be inlined. Other host packages must stay external.
const onlyBundle = ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-brand']

export default defineConfig([
  {
    name: 'dsh-qoder-worker',
    entry: {
      index: 'src/index.ts',
      invariant: 'src/invariant.ts',
    },
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: true,
    clean: true,
    deps: { neverBundle: external, onlyBundle },
  },
  {
    name: 'dsh-qoder-worker/client',
    entry: { client: 'src/client/index.ts' },
    outDir: 'lib',
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    dts: false,
    sourcemap: false,
    clean: false,
    deps: {
      onlyBundle,
      neverBundle: [
        'react',
        'react/jsx-runtime',
        '@deepseek-ai/cordis',
        '@deepseek-ai/dsh-api-remotes',
        '@deepseek-ai/dsh-client-locale',
        '@deepseek-ai/dsh-client-ui-settings',
        '@deepseek-ai/dsh-client-ui-slots',
        '@deepseek-ai/dsh-client-ui-primitives',
      ],
    },
    define: { 'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production') },
    plugins: [cssModules, inlineSvg],
    outputOptions: {
      entryFileNames: 'client.js',
      banner: 'window.__ModuleLoader__.load({ id: "dsh-qoder-worker", factory: (require) => {',
      footer: 'return module.exports; } });',
      intro: 'var module = { exports: {} }; var exports = module.exports;',
    },
  },
])
