/**
 * Qoder account management: list, add, edit, remove.
 *
 * The card is the only place a second account can be created, so it also owns the two
 * facts a new account needs: the deployment it talks to and the PAT issued for that
 * deployment. A PAT is validated by the host against the account's own endpoints
 * before it is stored, because a public-site token is rejected by an enterprise
 * tenant and the reverse — storing first would only fail later, during a request.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { accountPatRef } from '../dsh/credential-contract.ts'
import type { QoderAccountView, QoderRpcResult } from '../dsh/rpc-channel.ts'
import type { QoderRegion } from '../qoder/region.ts'
import type { QoderCredentialCopy } from './locales.ts'
import type { QoderRpcCaller } from './rpc-client.ts'
import type { QoderAuthorizationOperations, QoderCredentialOperations } from './credential-operations.ts'
import { QoderBrowserLogin } from './QoderBrowserLogin.tsx'
import css from './QoderCredentialCard.module.css'

/** Injected face of this card. */
export interface QoderAccountsInjected {
  rpc: QoderRpcCaller
  t(key: QoderCredentialCopy, values?: Record<string, string | number>): string
  credentials: {
    describe(refs: string[]): Promise<{ ok: boolean; value?: Record<string, { configured: boolean }> }>
  }
  /** Sign-in calls, so each account can host the provider's own login block. */
  authorization?: QoderAuthorizationOperations
  /**
   * Credential adapters for that block.
   *
   * Every call takes an account id: a sign-in that wrote the legacy global record
   * would leave the account looking unconfigured right after a successful login.
   */
  signIn?: Pick<QoderCredentialOperations, 'describe' | 'describePat' | 'store' | 'remove' | 'getAccount'> & Partial<Pick<QoderCredentialOperations, 'subscribe'>>
}

type AccountsResult = QoderRpcResult<{ accounts: readonly QoderAccountView[]; autoCheckIn: boolean; checkInMinute: number }>

const emptyDraft = {
  id: '',
  label: '',
  region: 'china' as QoderRegion,
  vpcInstance: '',
  kind: 'personal' as 'personal' | 'enterprise',
  pat: '',
}

/** One account row plus its stored-credential state. */
interface Row {
  account: QoderAccountView
  patConfigured: boolean
}

/**
 * Account list rendered inside the Qoder card on the model settings page.
 *
 * It is a panel rather than its own settings section: an account is configured where
 * the Qoder credential already is, so adding one is a row here, not a detour.
 */
export function QoderAccountsPanel({ rpc, t, credentials, authorization, signIn }: QoderAccountsInjected) {
  const [rows, setRows] = useState<readonly Row[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string }>()
  const [showAdd, setShowAdd] = useState(false)
  const [draft, setDraft] = useState({ ...emptyDraft })
  const [pendingRemove, setPendingRemove] = useState<string>()

  const describePats = useCallback(async (accounts: readonly QoderAccountView[]) => {
    if (accounts.length === 0) return new Map<string, boolean>()
    const refs = accounts.map(account => accountPatRef(account.id))
    const result = await credentials.describe(refs).catch(() => ({ ok: false as const }))
    const configured = new Map<string, boolean>()
    for (const account of accounts) {
      configured.set(account.id, result.ok === true && result.value?.[accountPatRef(account.id)]?.configured === true)
    }
    return configured
  }, [credentials])

  const load = useCallback(async () => {
    setStatus(current => current === 'ready' ? current : 'loading')
    const result = await rpc.call('accounts', {}) as AccountsResult
    if (!result.ok) {
      setStatus('failed')
      setNotice({ kind: 'error', text: result.error.message })
      return
    }
    const pats = await describePats(result.value.accounts)
    setRows(result.value.accounts.map(account => ({ account, patConfigured: pats.get(account.id) === true })))
    setStatus('ready')
  }, [describePats, rpc])

  useEffect(() => { void load() }, [load])

  /** Apply one mutation's reply, so the list never drifts from the host. */
  const applyView = useCallback(async (result: AccountsResult) => {
    if (!result.ok) {
      setNotice({ kind: 'error', text: result.error.message })
      return false
    }
    const pats = await describePats(result.value.accounts)
    setRows(result.value.accounts.map(account => ({ account, patConfigured: pats.get(account.id) === true })))
    return true
  }, [describePats])

  const mutate = useCallback(async (run: () => Promise<AccountsResult>, success: string) => {
    setBusy(true)
    setNotice(undefined)
    try {
      const result = await run()
      if (await applyView(result)) setNotice({ kind: 'success', text: success })
    } catch (error) {
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
    } finally {
      setBusy(false)
    }
  }, [applyView])

  const addAccount = async () => {
    const id = draft.id.trim()
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
      setNotice({ kind: 'error', text: t('accountIdInvalid') })
      return
    }
    await mutate(() => rpc.call('addAccount', {
      id,
      ...draft.label.trim().length > 0 ? { label: draft.label.trim() } : {},
      region: draft.region,
      ...draft.vpcInstance.trim().length > 0 ? { vpcInstance: draft.vpcInstance.trim() } : {},
      kind: draft.vpcInstance.trim().length > 0 ? 'enterprise' : draft.kind,
      ...draft.pat.trim().length > 0 ? { pat: draft.pat.trim() } : {},
    }) as Promise<AccountsResult>, t('accountAdded'))
    setShowAdd(false)
    setDraft({ ...emptyDraft })
  }

  const toggle = (account: QoderAccountView, field: 'enabled' | 'autoCheckIn', value: boolean) => {
    void mutate(() => rpc.call('updateAccount', { id: account.id, [field]: value }) as Promise<AccountsResult>,
      field === 'enabled' ? (value ? t('accountEnabledNotice') : t('accountDisabledNotice')) : t('accountScheduleSaved'))
  }

  const setMinute = (account: QoderAccountView, minute: number) => {
    void mutate(() => rpc.call('updateAccount', { id: account.id, checkInMinute: minute }) as Promise<AccountsResult>, t('accountScheduleSaved'))
  }

  const remove = (id: string) => {
    setPendingRemove(undefined)
    void mutate(() => rpc.call('removeAccount', { id }) as Promise<AccountsResult>, t('accountRemoved'))
  }

  const order = useMemo(() => rows.map(row => row.account), [rows])

  return <div className={css.featureSection}>
    <div className={css.connectionHead}>
      <strong className={css.featureSectionTitle}>{t('accountsTitle')}</strong>
      <div className={css.connectionActions}>
        <button type="button" className={css.primary} disabled={busy || status === 'loading'}
          onClick={() => { setShowAdd(value => !value); setNotice(undefined) }}>
          {showAdd ? t('accountCancel') : t('accountAdd')}
        </button>
      </div>
    </div>
    <p className={css.hint}>{t('accountsHint')}</p>

    {notice ? <p role="status" className={notice.kind === 'error' ? css.error : css.success}>{notice.text}</p> : null}
    {status === 'failed' ? <p className={css.error} role="alert">{t('accountsLoadFailed')}</p> : null}
    {status === 'loading' ? <p className={css.hint}>{t('accountsLoading')}</p> : null}

    {showAdd ? (
      <div className={css.editor}>
        <label className={css.label}>{t('accountIdLabel')}
          <input className={css.input} value={draft.id} placeholder="work" disabled={busy}
            onChange={event => {
              const value = event.currentTarget.value
              setDraft(current => ({ ...current, id: value }))
            }} />
        </label>
        <p className={css.featureHint}>{t('accountIdHint')}</p>
        <label className={css.label}>{t('accountLabelLabel')}
          <input className={css.input} value={draft.label} placeholder="Qoder 工作号" disabled={busy}
            onChange={event => {
              const value = event.currentTarget.value
              setDraft(current => ({ ...current, label: value }))
            }} />
        </label>
        <label className={css.label}>{t('regionLabel')}
          <select className={css.input} value={draft.region} disabled={busy}
            onChange={event => {
              const value = event.currentTarget.value
              setDraft(current => ({ ...current, region: value === 'global' ? 'global' : 'china' }))
            }}>
            <option value="china">{t('regionChina')}</option>
            <option value="global">{t('regionGlobal')}</option>
          </select>
        </label>
        <label className={css.label}>{t('accountVpcLabel')}
          <input className={css.input} value={draft.vpcInstance} placeholder="acme" disabled={busy}
            onChange={event => {
              const value = event.currentTarget.value
              setDraft(current => ({ ...current, vpcInstance: value }))
            }} />
        </label>
        <p className={css.featureHint}>{t('accountVpcHint')}</p>
        <label className={css.label}>{t('accountPatLabel')}
          <input className={css.input} type="password" value={draft.pat} placeholder="pt-..." disabled={busy}
            onChange={event => {
              const value = event.currentTarget.value
              setDraft(current => ({ ...current, pat: value }))
            }} />
        </label>
        <p className={css.featureHint}>{t('accountPatHint')}</p>
        <div className={css.actions}>
          <button type="button" className={css.primary} disabled={busy} onClick={() => { void addAccount() }}>{t('accountCreate')}</button>
        </div>
      </div>
    ) : null}

    <div className={css.accountSection}>
      {order.map((account) => {
        const row = rows.find(candidate => candidate.account.id === account.id)
        const configured = row?.patConfigured === true
        return (
          <div className={css.accountSection} key={account.id}>
            <div className={css.credentialRowHead}>
            <div className={css.credentialIdentity}>
              <span className={`${css.credentialDot} ${configured ? css.credentialDotConfigured : css.credentialDotMissing}`} aria-hidden="true" />
              <div>
                <div className={css.credentialName}>{account.label}</div>
                <div className={css.quotaMeta}>
                  <code>{account.id}</code>
                  {' · '}
                  {account.region === 'china' ? t('regionChina') : t('regionGlobal')}
                  {account.vpcInstance === undefined ? '' : ` · VPC ${account.vpcInstance}`}
                  {' · '}
                  {configured ? t('accountPatConfigured') : t('accountPatMissing')}
                </div>
                {account.checkInEligible
                  ? (
                    <div className={css.quotaMeta}>
                      <label>
                        <input type="checkbox" checked={account.autoCheckIn} disabled={busy}
                          onChange={event => toggle(account, 'autoCheckIn', event.currentTarget.checked)} />
                        {' '}{t('accountAutoCheckIn')}
                      </label>
                      {' · '}
                      <input className={css.input} type="number" min={0} max={1439} value={account.checkInMinute}
                        disabled={busy || !account.autoCheckIn} style={{ width: '5.5em' }}
                        onChange={event => setMinute(account, Number(event.currentTarget.value))} />
                      {' '}{t('accountCheckInMinute')}
                      {account.nextCheckInAt === undefined ? null
                        : ` · ${t('accountNextCheckIn', { time: new Date(account.nextCheckInAt).toLocaleString() })}`}
                    </div>
                  )
                  : <div className={css.quotaMeta}>{t('accountNoCheckIn')}</div>}
                <div className={css.quotaMeta}>
                  <label>
                    <input type="checkbox" checked={account.enabled} disabled={busy}
                      onChange={event => toggle(account, 'enabled', event.currentTarget.checked)} />
                    {' '}{t('accountEnabled')}
                  </label>
                </div>
                {pendingRemove === account.id
                  ? (
                    <div className={css.actions}>
                      <span className={css.error}>{t('accountRemoveConfirm')}</span>
                      <button type="button" className={css.danger} disabled={busy}
                        onClick={() => remove(account.id)}>{t('accountRemove')}</button>
                      <button type="button" className={css.secondary} disabled={busy}
                        onClick={() => setPendingRemove(undefined)}>{t('cancel')}</button>
                    </div>
                  )
                  : null}
              </div>
            </div>
            <div className={css.actions}>
              <button type="button" className={css.linkButton} disabled={busy}
                onClick={() => setPendingRemove(account.id)}>{t('accountRemove')}</button>
            </div>
            </div>
            {authorization === undefined || signIn === undefined ? null : <div className={css.accountSignIn}>
              <QoderBrowserLogin
                region={account.region}
                accountId={account.id}
                operations={authorization}
                credentials={signIn}
                t={t}
              />
            </div>}
          </div>
        )
      })}
    </div>
  </div>
}
