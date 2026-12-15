import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { en } from '../src/client/locales.ts'

interface VNode {
  type: unknown
  props: { children?: unknown; [key: string]: unknown }
}

function nodes(value: unknown): VNode[] {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (!value || typeof value !== 'object' || !('props' in value)) return []
  const node = value as VNode
  return [node, ...nodes(node.props.children)]
}

function text(value: unknown): string {
  if (Array.isArray(value)) return value.map(text).join(' ')
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  if (value && typeof value === 'object' && 'props' in value) return text((value as VNode).props.children)
  return ''
}

/**
 * Render QoderAccountsPanel with hooks whose state updaters run during the next
 * render, as React does. The typed event object loses its currentTarget right
 * after the change handler returns, which catches handlers that read it inside
 * a deferred state updater.
 */
async function mountPanel() {
  const filename = new URL('../src/client/QoderAccountsCard.tsx', import.meta.url)
  const source = ts.transpileModule(await readFile(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText
  const require = createRequire(filename)

  interface HookCell {
    value?: unknown
    initialized?: boolean
    queued?: unknown[]
    deps?: readonly unknown[]
    cleanup?: () => void
  }

  const cells: HookCell[] = []
  let cursor = 0
  let dirty = true
  let mounted = true
  let tree: unknown
  let pendingEffects: Array<{ cell: HookCell; create: () => void | (() => void) }> = []

  const next = (): HookCell => cells[cursor++] ?? (cells[cursor - 1] = {})
  const same = (a: readonly unknown[] | undefined, b: readonly unknown[]) =>
    a?.length === b.length && b.every((value, index) => Object.is(value, a[index]))

  const flushQueuedUpdates = () => {
    for (const cell of cells) {
      if (!cell.queued?.length) continue
      let value = cell.value
      for (const update of cell.queued) {
        value = typeof update === 'function' ? (update as (current: unknown) => unknown)(value) : update
      }
      cell.value = value
      cell.queued = []
    }
  }

  const hooks = {
    useState(initial: unknown) {
      const cell = next()
      if (!cell.initialized) {
        cell.value = typeof initial === 'function' ? (initial as () => unknown)() : initial
        cell.initialized = true
        cell.queued = []
      }
      return [cell.value, (update: unknown) => {
        if (!mounted) return
        cell.queued!.push(update)
        dirty = true
      }]
    },
    useCallback(callback: unknown, deps: readonly unknown[]) {
      const cell = next()
      if (!same(cell.deps, deps)) {
        cell.value = callback
        cell.deps = deps
      }
      return cell.value
    },
    useMemo(factory: () => unknown, deps: readonly unknown[]) {
      const cell = next()
      if (!same(cell.deps, deps)) {
        cell.value = factory()
        cell.deps = deps
      }
      return cell.value
    },
    useEffect(create: () => void | (() => void), deps: readonly unknown[]) {
      const cell = next()
      if (!same(cell.deps, deps)) {
        cell.deps = deps
        pendingEffects.push({ cell, create })
      }
    },
  }

  const exports: Record<string, (props: object) => VNode> = {}
  runInNewContext(source, {
    exports,
    require: (id: string) => id === 'react' ? hooks
      : id.endsWith('.css') ? { __esModule: true, default: new Proxy({}, { get: (_, prop) => String(prop) }) }
      : id.endsWith('/QoderBrowserLogin.tsx') ? { QoderBrowserLogin: () => null }
      : require(id),
  })

  const rpc = {
    call: async (method: string) => {
      assert.equal(method, 'accounts')
      return { ok: true as const, value: { accounts: [], autoCheckIn: false, checkInMinute: 0 } }
    },
  }
  const credentials = { describe: async () => ({ ok: true as const, value: {} }) }
  const props = {
    rpc,
    credentials,
    t: (key: keyof typeof en, values?: Record<string, string | number>) =>
      Object.entries(values ?? {}).reduce((copy, [name, value]) => copy.replaceAll(`{${name}}`, String(value)), en[key]),
  }

  const render = () => {
    dirty = false
    cursor = 0
    pendingEffects = []
    flushQueuedUpdates()
    tree = exports.QoderAccountsPanel(props)
    for (const { cell, create } of pendingEffects) {
      cell.cleanup?.()
      cell.cleanup = create() || undefined
    }
  }

  const settle = async () => {
    for (let tick = 0; tick < 50; tick++) {
      await Promise.resolve()
      if (dirty) render()
    }
    if (dirty) render()
  }

  render()
  await settle()
  return { settle, tree: () => tree, unmount: () => { mounted = false; for (const cell of cells) cell.cleanup?.() } }
}

test('account creation form survives typing in every field', async () => {
  const panel = await mountPanel()
  try {
    const add = nodes(panel.tree()).find(node => node.type === 'button' && text(node.props.children) === en.accountAdd)
    assert.ok(add)
    assert.equal(add.props.disabled, false)
    ;(add.props.onClick as () => void)()
    await panel.settle()

    const inputs = () => nodes(panel.tree()).filter(node => node.type === 'input')
    const idInput = () => inputs().find(node => node.props.placeholder === 'work')
    const labelInput = () => inputs().find(node => node.props.placeholder === 'Qoder 工作号')
    const vpcInput = () => inputs()[2]
    const patInput = () => inputs().find(node => node.props.placeholder === 'pt-...')
    const regionSelect = () => nodes(panel.tree()).find(node => node.type === 'select')
    assert.equal(inputs().length, 4)
    assert.ok(regionSelect())

    const typeInto = async (read: () => VNode | undefined, value: string, expected: string) => {
      const field = read()
      assert.ok(field)
      const handler = field.props.onChange as (event: unknown) => void
      assert.equal(typeof handler, 'function')
      let currentTarget: { value: string } | null = { value }
      handler({
        get currentTarget() {
          return currentTarget
        },
      })
      // React clears currentTarget once the event handler returns; any deferred
      // state updater that still reads it will throw during the next render.
      currentTarget = null
      await panel.settle()
      assert.equal(read()?.props.value, expected)
    }

    await typeInto(idInput, 'work', 'work')
    await typeInto(labelInput, 'Qoder 工作号', 'Qoder 工作号')
    await typeInto(regionSelect, 'global', 'global')
    await typeInto(vpcInput, 'acme', 'acme')
    await typeInto(patInput, 'pt-secret', 'pt-secret')

    assert.equal(inputs().length, 4)
    const buttons = nodes(panel.tree()).filter(node => node.type === 'button')
    assert.ok(buttons.some(node => text(node.props.children) === en.accountCancel))
  } finally {
    panel.unmount()
  }
})
