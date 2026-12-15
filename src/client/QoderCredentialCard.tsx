import { useRef, useState, useSyncExternalStore } from 'react'
import type { QoderRegion } from '../qoder/region.ts'
import { regionOf, type QoderCredentialInjected } from './credential-operations.ts'
import { QoderBrowserLogin } from './QoderBrowserLogin.tsx'
import { operationNotice } from './operation-result.ts'
import type { QoderCredentialCopy } from './locales.ts'
import { createElement, type ComponentType } from 'react'
import type { QoderAccountsInjected } from './QoderAccountsCard.tsx'
import type { QoderRpcCaller } from './rpc-client.ts'
import css from './QoderCredentialCard.module.css'

export type QoderCredentialCardProps = QoderCredentialInjected & {
  /**
   * Account list component, injected rather than imported.
   *
   * The browser shell supplies it at registration time; keeping it out of this
   * module's import graph is also what lets the card be rendered on its own.
   */
  AccountsPanel?: ComponentType<QoderAccountsInjected>
  /** Settings RPC, used by the account panel for its add/update/remove calls. */
  rpc?: QoderRpcCaller
  /** Credential presence lookups, so a row can say whether its PAT is stored. */
  credentials?: {
    describe(refs: string[]): Promise<{ ok: boolean; value?: Record<string, { configured: boolean }> }>
  }
}

/** Region selection stays outside the keyed account state, so old identities never flash. */
export function QoderCredentialCard({ operations, t, rpc, credentials, AccountsPanel }: QoderCredentialCardProps) {
  const snapshot = useSyncExternalStore(operations.subscribeModels, operations.getModelSnapshot, operations.getModelSnapshot)
  const region = regionOf(snapshot.value)
  const [changing, setChanging] = useState(false)
  const [accountBusy, setAccountBusy] = useState(false)
  const [notice, setNotice] = useState<QoderCredentialCopy>()
  const mutating = useRef(false)
  const canChange = snapshot.status === 'ready' && snapshot.writable && !changing && !accountBusy

  const changeRegion = async (next: QoderRegion) => {
    if (!canChange || next === region || mutating.current) return
    mutating.current = true
    setChanging(true)
    setNotice(undefined)
    try { const result = await operations.storeRegion(next); setNotice(result.ok ? 'regionChanged' : operationNotice(result.error, 'regionChangeFailed')) }
    catch { setNotice('regionChangeFailed') }
    finally { mutating.current = false; setChanging(false) }
  }

  /** Props for the account panel, which hosts a per-account sign-in block. */
  const renderAccountsPanel = (panel: ComponentType<QoderAccountsInjected>, caller: QoderRpcCaller) =>
    createElement(panel, {
      rpc: caller, t, credentials: credentials!,
      ...operations.authorization === undefined ? {} : { authorization: operations.authorization },
      signIn: {
        describe: operations.describe,
        describePat: operations.describePat,
        store: operations.store,
        remove: operations.remove,
        getAccount: operations.getAccount,
      },
    })
  // A multi-account profile owns its credentials per account, so the region-level
  // login block would describe a credential nothing reads any more — and it lists the
  // very tenant that already appears as an account row below it.
  // An account-managed configuration always carries the `accounts` array,
  // even when it is empty. Only an omitted field keeps the historical
  // single-account region sign-in block.
  const accounts = snapshot.value?.accounts
  if (Array.isArray(accounts)) {
    return <section className={`${css.credential} ${css.credentialEditor}`} aria-label={t('accountConnectionTitle')}>
      {AccountsPanel === undefined || rpc === undefined || credentials === undefined
        ? null
        : renderAccountsPanel(AccountsPanel, rpc)}
    </section>
  }

  return <section className={`${css.credential} ${css.credentialEditor}`} aria-label={t('accountConnectionTitle')}>
    <div className={css.connectionHead}>
      <strong className={css.credentialName}>{t('accountConnectionTitle')}</strong>
      <div className={css.regionGroup} role="radiogroup" aria-label={t('regionLabel')}>
        {(['global', 'china'] as const).map(value => <button key={value} type="button" role="radio"
          aria-checked={region === value} disabled={!canChange}
          className={`${css.regionOption} ${region === value ? css.regionOptionActive : ''}`}
          onClick={() => { void changeRegion(value) }}>{t(value === 'china' ? 'regionChina' : 'regionGlobal')}</button>)}
      </div>
    </div>
    {notice ? <p role="status" className={notice !== 'regionChanged' ? css.error : css.label}>{t(notice)}</p> : null}
    <QoderBrowserLogin key={region} region={region} operations={operations.authorization} credentials={operations} onBusyChange={setAccountBusy} t={t} />
    <p className={css.sharedNote}>{t('sharedAuthorization')}</p>
    {AccountsPanel === undefined || rpc === undefined || credentials === undefined
      ? null
      : renderAccountsPanel(AccountsPanel, rpc)}
  </section>
}
