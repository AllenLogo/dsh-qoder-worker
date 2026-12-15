/** Browser contributions for the Qoder account and managed credential. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings-models/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-api-settings-controller/remote'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { qoderCredentialRef } from '../dsh/credential-contract.ts'
import { createSettingsOperations, type ModelForm } from './settings-operations.ts'
import { QoderQueueStatus } from './QoderQueueStatus.tsx'
import { QoderAccountCard } from './QoderAccountCard.tsx'
import { QoderCredentialCard } from './QoderCredentialCard.tsx'
import { QoderContextSelect } from './QoderContextSelect.tsx'
import { regionOf } from './credential-operations.ts'
import type {
  QoderCredentialOperations,
  QoderModelSettingsSection,
} from './credential-operations.ts'
import { en, zh, type QoderCredentialCopy } from './locales.ts'
import { QoderModelCatalogEditor } from './model-catalog-editor.ts'
import { createCatalogEvents } from './catalog-events.ts'
import { createSessionTierEvents } from './session-tier-events.ts'
import { createQoderRpcCaller } from './rpc-client.ts'
import { QoderSettingsNavIcon } from './QoderSettingsNavIcon.tsx'
import { readQoderSettingsNamespace } from './settings-bootstrap.ts'
import { QoderModelLabel, type ModelLabelOwner } from './QoderModelLabel.tsx'
import { createModelRates } from './model-rates.ts'
import { createQuotaSummary } from './quota-summary.ts'
import { QoderAccountsPanel } from './QoderAccountsCard.tsx'
import { QoderQuotaBadge } from './QoderQuotaBadge.tsx'
import { accountRoute } from '../dsh/credential-contract.ts'

const localeNamespace = 'settings.qoderCredential'
const settingsSectionId = 'dsh-qoder-worker'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'settings.qoderCredential': QoderCredentialCopy
  }

  // The slot is optional on hosts older than the model-label extension.
  interface SlotMap {
    'conversation.input.model.label': { kind: 'single'; scope: 'session'; inline: true; owner: ModelLabelOwner }
  }
}

export const inject = ['slots', 'locale', 'remote', 'remote.credentials', 'configForms']

const fill = (text: string, values?: Record<string, string | number>): string => {
  if (!values) return text
  return Object.entries(values).reduce(
    (next, [key, value]) => next.replace(new RegExp(`\\{${key}\\}`, 'g'), String(value)),
    text,
  )
}

export function apply(ctx: ClientContext): Promise<void> {
  // Resolve declared services before the asynchronous bootstrap so missing
  // injection remains an immediate startup error rather than a misleading
  // namespace/network failure.
  void ctx.configForms
  assertCredentials(ctx)

  const controller = new AbortController()
  let disposed = false
  ctx.effect(() => () => {
    disposed = true
    controller.abort()
  }, 'qoder-worker: settings namespace bootstrap')

  const rpc = createQoderRpcCaller()
  return readQoderSettingsNamespace(rpc, controller.signal).then(settingsNamespace => {
    if (disposed || controller.signal.aborted) return
    if (settingsNamespace === undefined) return
    mount(ctx, ctx.configForms.get<QoderModelSettingsSection>(settingsNamespace), rpc)
  })
}

function assertCredentials(ctx: ClientContext): void {
  const credentials = ctx.remote.credentials
  if (!credentials || typeof credentials.describe !== 'function' || typeof credentials.set !== 'function' || typeof credentials.unset !== 'function') {
    throw new Error('Qoder settings require the DSH credentials Remote API.')
  }
}

function mount(ctx: ClientContext, modelScope: ModelForm, rpc: ReturnType<typeof createQoderRpcCaller>): void {
  ctx.effect(() => ctx.locale.register(localeNamespace, { zh, en }), 'qoder-worker: credential copy')

  const credentials = ctx.remote.credentials
  assertCredentials(ctx)
  const tierEvents = createSessionTierEvents()
  const catalogEvents = createCatalogEvents(rpc)
  const catalogEditors = new Map<string, QoderModelCatalogEditor>()
  ctx.effect(() => () => catalogEvents.dispose(), 'qoder-worker: model catalog events')
  ctx.effect(() => () => tierEvents.dispose(), 'qoder-worker: session context tier events')

  const readModelSnapshot = () => modelScope.getSnapshot()
  // Every call carries the account it acts on: two accounts share the region but never
  // the credential record, so a region-only sign-in would authenticate the wrong one.
  const authorizationOperations = {
    read: (region: import('../qoder/region.ts').QoderRegion, accountId?: string) => rpc.call('authorization', {
      region, ...accountId === undefined ? {} : { accountId },
    }),
    begin: (region: import('../qoder/region.ts').QoderRegion, accountId?: string) => rpc.call('beginLogin', {
      region, ...accountId === undefined ? {} : { accountId },
    }),
    cancel: (region: import('../qoder/region.ts').QoderRegion, accountId?: string) => rpc.call('cancelLogin', {
      region, ...accountId === undefined ? {} : { accountId },
    }),
    select: (region: import('../qoder/region.ts').QoderRegion, method: 'pat' | 'browser' | 'none', accountId?: string) => rpc.call('selectAuthorization', {
      region, method, ...accountId === undefined ? {} : { accountId },
    }),
  }
  const operations: QoderCredentialOperations = {
    authorization: authorizationOperations,
    ...createSettingsOperations(credentials, modelScope, authorizationOperations, rpc),
    getAccount: async (force, accountId) => await rpc.call('account', {
      ...force === undefined ? {} : { force },
      ...accountId === undefined ? {} : { accountId },
    }),
    getAccounts: async () => {
      const result = await rpc.call('accounts', {})
      return result.ok ? { ok: true as const, value: result.value.accounts } : result
    },
    getModelSnapshot: readModelSnapshot,
    subscribeModels: listener => modelScope.subscribe(listener),
    getCatalogEditor: (region, models, accountId) => {
      // One editor per account: two accounts in one region have different catalogs.
      const key = `${accountId ?? ''}:${region}`
      let editor = catalogEditors.get(key)
      if (!editor) {
        editor = new QoderModelCatalogEditor(region, models, operations, accountId)
        catalogEditors.set(key, editor)
      }
      return editor
    },
    refreshCatalog: (region, accountId) => rpc.call('refreshCatalog', {
      region, ...accountId === undefined ? {} : { accountId },
    }),
    editCatalog: (region, edit, accountId) => rpc.call('editCatalog', {
      region, edit, ...accountId === undefined ? {} : { accountId },
    }),
    subscribeCatalog: (region, listener, accountId) => catalogEvents.subscribe(region, listener, accountId),
    subscribeSessionTiers: (scope, listener) => tierEvents.subscribe(scope, listener),

    subscribe: listener => {
      const reference = ctx.remote.$on('credentials/reference-updated', (ref: string) => {
        if (ref === qoderCredentialRef) listener()
      })
      const record = ctx.remote.$on('credentials/record-updated', (key: string) => {
        if (key === `qoder-worker/${regionOf(readModelSnapshot().value)}`) listener()
      })
      return () => { reference(); record() }
    },
  }
  const rawT = ctx.locale.bind(localeNamespace)
  const t = (key: QoderCredentialCopy, values?: Record<string, string | number>): string => {
    const raw = rawT(key)
    return fill(raw, values)
  }
  /**
   * Read the live UI locale. Cards call this during render, so a language
   * switch re-resolves provider copy instead of reusing a setup-time snapshot.
   */
  const activeLocale = (): string => ctx.locale.getLocale().active

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: settingsSectionId,
    order: 15,
    label: () => t('nav'),
    locale: localeNamespace,
    inject: () => ({ operations, t, activeLocale }),
  }, QoderAccountCard))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon',
    id: settingsSectionId,
  }, QoderSettingsNavIcon))
  ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
    name: 'settings.models.footer',
    id: 'qoder-credential',
    order: 15,
    locale: localeNamespace,
    // Account management belongs to this card: it is already where a Qoder account
    // is configured, so a second account is one more row here rather than a
    // separate settings page.
    inject: () => ({
      operations,
      t,
      activeLocale,
      rpc,
      AccountsPanel: QoderAccountsPanel,
      // The account panel hosts the provider's own sign-in block, which needs the same
      // authorization calls and account-scoped credential adapters the card uses.
      authorization: operations.authorization,
      signIn: {
        describe: operations.describe,
        describePat: operations.describePat,
        store: operations.store,
        remove: operations.remove,
        getAccount: operations.getAccount,
        subscribe: operations.subscribe,
      },
      credentials: {
        describe: async (refs: string[]) => {
          const response = await ctx.remote.credentials.describe(refs)
          return response.ok
            ? { ok: true as const, value: response.value as Record<string, { configured: boolean }> }
            : { ok: false as const }
        },
      },
    }),
  }, QoderCredentialCard))

  const modelLabelSlot = 'conversation.input.model.label'
  ctx.slots.inject(modelLabelSlot, function* () {
    const occupied = new Set(ctx.slots.entries?.(modelLabelSlot).map(entry => entry.options?.priority ?? 0))
    const rates = createModelRates(rpc, modelScope)
    // Quota and image capability are per account, so the summary follows the
    // account list rather than the model list a caller happens to render.
    const quota = createQuotaSummary(rpc, {
      // The label keys a row by provider route, while the RPC addresses an account
      // id, so both travel together.
      targets: () => (modelScope.getSnapshot().value?.accounts ?? [])
        .flatMap(account => typeof account.id === 'string' && account.id.length > 0
          ? [{ accountId: account.id, providerId: accountRoute(account.id) }]
          : []),
    })
    // DSH renders the lowest priority. Move upward to yield to existing entries.
    let priority = 100
    for (let attempt = 0; attempt < 3; attempt++, priority++) {
      while (occupied.has(priority)) priority++
      let unregister: () => void
      try {
        unregister = ctx.slots.register({
          name: modelLabelSlot,
          priority,
          locale: localeNamespace,
          inject: () => ({
            rates,
            quota,
            t,
            resolveBadgeText: ctx.locale.resolveText.bind(ctx.locale),
          }),
        }, QoderModelLabel)
      } catch (error) {
        if (String(error).includes(`single slot "${modelLabelSlot}" already has a registration at priority `)) continue
        break
      }
      yield () => { rates.dispose(); quota.dispose() }
      yield ctx.remote.$on('llm/adapters-updated', () => { rates.refresh(); quota.refresh() })
      yield unregister
      return
    }
    rates.dispose()
    quota.dispose()
  })
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'qoder-model-queue', order: 30,
    locale: localeNamespace,
    inject: (sessionId: string) => ({ sessionId, rpc, t }),
  }, QoderQueueStatus))
  // Bind the control to the live model-directory service and its session faces.
  // A setup-time optional lookup does not follow service readiness or replacement.
  ctx.inject(['modelDirectories', 'sessions', 'remote.session'], (scope: ClientContext) => {
    scope.slots.inject('conversation.input.right', () => scope.slots.register({
      name: 'conversation.input.right',
      id: 'qoder-context-select',
      order: 10,
      inject: (sessionId: string) => {
        let directory: import('./QoderContextSelect.tsx').ModelDirectoryStoreLike | undefined
        try {
          const modelDirectories = scope.get('modelDirectories')
          directory = sessionId && modelDirectories ? modelDirectories.directoryFor(SessionId(sessionId)).store : undefined
        } catch {
          // directoryFor resolution may throw if session scope is not ready yet
        }
        return {
          sessionId,
          directory,
          operations,
          t,
          activeLocale,
        }
      },
    }, QoderContextSelect))
    // Remaining quota sits beside the model controls: it answers a question asked
    // while chatting, and it follows whichever account owns the selected model.
    // The sibling connector readout (dsh-connect-workbuddy) sits at 4, immediately
    // before the model controls; 5 places this balance right beside it without
    // claiming the same priority, so whichever provider is selected the figure lands
    // in the same spot.
    scope.slots.inject('conversation.input.right', () => scope.slots.register({
      name: 'conversation.input.right',
      id: 'qoder-quota-badge',
      order: 5,
      inject: (sessionId: string) => {
        let directory: import('./QoderQuotaBadge.tsx').QuotaDirectoryStore | undefined
        try {
          const modelDirectories = scope.get('modelDirectories')
          directory = sessionId && modelDirectories ? modelDirectories.directoryFor(SessionId(sessionId)).store : undefined
        } catch {
          // directoryFor may throw before the session scope is ready.
        }
        return { directory, operations, rpc, t, ...sessionId ? { sessionId } : {} }
      },
    }, QoderQuotaBadge))
  })
}
