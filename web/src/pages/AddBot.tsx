import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ApiError, api } from '../api'
import { botPath } from '../botRoutes'
import {
  Banner,
  Button,
  Card,
  ErrorState,
  Field,
  Input,
  Loading,
  Toggle,
} from '../components/ui'
import {
  SignerFields,
  buildSigner,
  emptySigner,
  isSignerComplete,
  type SignerState,
} from '../components/SignerFields'
import SignerConflictWarning from '../components/SignerConflictWarning'
import { SpreadField } from '../components/SettingsForm'
import type {
  Corridor,
  RfqAccessStatus,
  RfqEnrollment,
  Spread,
} from '../types'

/** Sentinel corridor id for the "enter your own" option in the picker. */
const CUSTOM = '__custom__'

/** The custom-corridor form, all fields as strings until submit. */
interface CustomState {
  chainId: string
  rpcUrl: string
  reactor: string
  collateral: string
  collateralDecimals: string
  debt: string
  debtDecimals: string
  feedUrl: string
}

const emptyCustom: CustomState = {
  chainId: '',
  rpcUrl: '',
  reactor: '',
  collateral: '',
  collateralDecimals: '18',
  debt: '',
  debtDecimals: '6',
  feedUrl: '',
}

/** The Sources step: a default per source, or the operator's own URL. */
interface SourcesState {
  feedMode: 'default' | 'own'
  /** Textile's feed for this corridor, from the template. Empty for custom. */
  feedDefault: string
  feedUrl: string
  rpcMode: 'default' | 'own'
  rpcDefault: string
  rpcUrl: string
}

const emptySources: SourcesState = {
  feedMode: 'default',
  feedDefault: '',
  feedUrl: '',
  rpcMode: 'default',
  rpcDefault: '',
  rpcUrl: '',
}

const isAddress =(s: string) => /^0x[0-9a-fA-F]{40}$/.test(s.trim())
const isHttpUrl = (s: string) => /^https?:\/\/\S+$/i.test(s.trim())
const decimalsOk = (s: string) => {
  const n = Number(s)
  return Number.isInteger(n) && n >= 0 && n <= 36
}

/** Every required field present and well-formed — gates the custom form's Next. */
function isCustomComplete(c: CustomState): boolean {
  const chain = Number(c.chainId)
  return (
    Number.isInteger(chain) &&
    chain > 0 &&
    isHttpUrl(c.rpcUrl) &&
    isHttpUrl(c.feedUrl) &&
    isAddress(c.reactor) &&
    isAddress(c.collateral) &&
    isAddress(c.debt) &&
    c.collateral.trim().toLowerCase() !== c.debt.trim().toLowerCase() &&
    decimalsOk(c.collateralDecimals) &&
    decimalsOk(c.debtDecimals)
  )
}

/** The wire shape the create API expects under `custom`. */
function buildCustom(c: CustomState) {
  return {
    chainId: Number(c.chainId),
    rpcUrl: c.rpcUrl.trim(),
    reactor: c.reactor.trim(),
    collateral: c.collateral.trim(),
    collateralDecimals: Number(c.collateralDecimals),
    debt: c.debt.trim(),
    debtDecimals: Number(c.debtDecimals),
    feedUrl: c.feedUrl.trim(),
  }
}

/**
 * The add-bot wizard: corridor, then name, then wallet.
 *
 * Deliberately three visible steps rather than one long form, matching the desktop
 * app. Nothing is sent until the last step, and the secret fields are never
 * pre-filled or read back — the API has no route that returns key material
 * (Create wallet returns a phrase once at generation time only).
 *
 * The corridor list comes from Textile, not from this build: a corridor listed
 * on the site shows up here on the next page load, with the config already
 * generated for it. When the panel can't reach Textile it serves the corridors
 * compiled into it and says so.
 *
 * The step also offers "Custom": a short form for a pair Textile doesn't list at
 * all. It collects only what can't be defaulted (chain, RPC, reactor, the two
 * tokens, a price feed); Permit2, the indexer, spreads and sizes default and are
 * editable later from the bot's Settings.
 */
export default function AddBot({ rfqDefault = false }: { rfqDefault?: boolean }) {
  const navigate = useNavigate()
  const [corridors, setCorridors] = useState<Corridor[] | null>(null)
  // Set when the panel served its built-in list because Textile was unreachable.
  const [catalogWarning, setCatalogWarning] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [step, setStep] = useState(0)
  const [corridorId, setCorridorId] = useState('')
  const [custom, setCustom] = useState<CustomState>(emptyCustom)
  // Within the corridor step, the custom picker swaps the list for the form.
  const [editingCustom, setEditingCustom] = useState(false)
  const [customMode, setCustomMode] = useState<'fields' | 'toml'>('fields')
  const [importedToml, setImportedToml] = useState('')
  const [importError, setImportError] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [signer, setSigner] = useState<SignerState>(emptySigner)
  const [start, setStart] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showTemplate, setShowTemplate] = useState(false)
  // Spread step: pre-filled from the corridor's template, editable here so the
  // operator sets it at create instead of discovering it later in Settings.
  const [spreads, setSpreads] = useState<{ buy: Spread; sell: Spread }>({
    buy: { kind: 'bps', value: '1' },
    sell: { kind: 'bps', value: '1' },
  })
  // Sources step: Textile's defaults for this corridor, or the operator's own.
  // An explicit choice on purpose — independent price sources make the venue
  // more robust, so the default is offered, not assumed.
  const [sources, setSources] = useState<SourcesState>(emptySources)
  // Name step: contact details for the venue access request. Held here for the
  // one-click Connect that follows the wallet step.
  const [contact, setContact] = useState({ email: '', whatsapp: '' })
  // After create the wizard keeps going instead of leaving for the bot page.
  // The create note and the Permit2 flag ride along to the end.
  const [createdBot, setCreatedBot] = useState<string | null>(null)
  const [createNote, setCreateNote] = useState<string | null>(null)
  const [needsPermit2, setNeedsPermit2] = useState(false)
  // The one-click Connect: registers the wallet with the venue, then files the
  // access request with the contact details from the Name step.
  const [connecting, setConnecting] = useState(false)
  const [connectError, setConnectError] = useState<string | null>(null)
  const [enrollment, setEnrollment] = useState<RfqEnrollment | null>(null)
  const [accessStatus, setAccessStatus] = useState<RfqAccessStatus | null>(null)
  const [accessMessage, setAccessMessage] = useState<string | null>(null)

  useEffect(() => {
    api
      .corridors()
      .then((r) => {
        setCorridors(r.corridors)
        setCatalogWarning(r.warning)
        // Pending corridors are listed but can't be built, so never preselect
        // one — the Next button would be dead on arrival.
        setCorridorId(r.corridors.find((c) => !c.pendingDeploy)?.id ?? '')
      })
      .catch((e) => setLoadError(e instanceof ApiError ? e.message : String(e)))
  }, [])

  // Re-seed the Spread and Sources steps from whichever template is in play:
  // the picked corridor's, the imported toml, or (custom fields) the operator's
  // own RPC/feed, which are then shown as "my own" rather than a default.
  useEffect(() => {
    const catalog = corridors?.find((c) => c.id === corridorId)
    const isCustomFields = corridorId === CUSTOM && customMode === 'fields'
    const template =
      corridorId === CUSTOM
        ? customMode === 'toml'
          ? importedToml
          : ''
        : (catalog?.tomlTemplate ?? '')
    const d = defaultsFromToml(template)
    setSpreads({
      buy: { kind: 'bps', value: d.buyBps ?? '1' },
      sell: { kind: 'bps', value: d.sellBps ?? '1' },
    })
    setSources({
      feedMode: isCustomFields ? 'own' : 'default',
      feedDefault: isCustomFields ? '' : (d.feedUrl ?? ''),
      feedUrl: isCustomFields ? custom.feedUrl : '',
      rpcMode: isCustomFields ? 'own' : 'default',
      rpcDefault: isCustomFields ? '' : (d.rpcUrl ?? ''),
      rpcUrl: isCustomFields ? custom.rpcUrl : '',
    })
  }, [corridors, corridorId, customMode, importedToml, custom.feedUrl, custom.rpcUrl])

  if (loadError && !corridors) return <ErrorState error={loadError} />
  if (!corridors) return <Loading what="the corridor list" />

  const isCustom = corridorId === CUSTOM
  const corridor = corridors.find((c) => c.id === corridorId)
  // The chain the new bot will trade on, for the shared-wallet check. Comes from
  // the preset, or from the custom form once a chain id is typed.
  const importedChainId = chainIdFromToml(importedToml)
  const chainId = isCustom
    ? customMode === 'toml'
      ? importedChainId
      : Number.isInteger(Number(custom.chainId)) && Number(custom.chainId) > 0
        ? Number(custom.chainId)
        : undefined
    : corridor?.chainId

  async function submit() {
    // Re-check right before create so a fleet change between typing and click
    // still gets a confirm. Soft warning only — the API does not refuse.
    if (chainId) {
      try {
        const check = await api.checkSigner({
          chainId,
          signer: buildSigner(signer),
        })
        if (check.conflicts.length > 0) {
          const names = check.conflicts.map((c) => c.name).join(', ')
          if (
            !window.confirm(
              `Another bot already uses this wallet on chain ${chainId}: ${names}.\n\nSharing one wallet across bots on the same chain races nonces and will cause issues. Create anyway?`,
            )
          ) {
            return
          }
        }
      } catch {
        // Create will surface a bad key; don't block on a check failure.
      }
    }
    setBusy(true)
    setError(null)
    try {
      const res = await api.createBot({
        name: name.trim(),
        ...(isCustom
          ? customMode === 'toml'
            ? { toml: importedToml }
            : { custom: buildCustom(custom) }
          : { corridorId }),
        // Wizard overrides, applied to the template on the server before it is
        // written — one atomic create, never a half-configured bot.
        buySpreadBps: spreads.buy.value.trim(),
        sellSpreadBps: spreads.sell.value.trim(),
        ...(sources.rpcMode === 'own' ? { rpcUrl: sources.rpcUrl.trim() } : {}),
        ...(sources.feedMode === 'own' ? { feedUrl: sources.feedUrl.trim() } : {}),
        start: rfqDefault ? false : start,
        signer: buildSigner(signer),
      })
      // Clear the secret from component state the moment it's no longer needed.
      setSigner(emptySigner)
      // Don't leave for the bot page yet: the wizard connects the bot to
      // Textile itself next.
      setCreatedBot(res.bot.name)
      setCreateNote(res.message)
      // From the create API — not `bot.running`. Docker can report running
      // before the bot's Permit2 preflight finishes (and fails).
      setNeedsPermit2(res.needsPermit2Approval)
      setStep(5)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  /**
   * One click: register the wallet with the venue (Connect), then file the
   * access request with the contact details. Two existing panel routes behind
   * one button. If the request fails after a successful enroll, the enrollment
   * is kept and Retry runs both again — enroll is a reconnect, so it's safe.
   */
  async function connect() {
    if (!createdBot) return
    setConnecting(true)
    setConnectError(null)
    try {
      const enrolled = await api.enrollRfq(createdBot)
      setEnrollment(enrolled.enrollment ?? null)
      if (enrolled.accessStatus) setAccessStatus(enrolled.accessStatus)
      const access = await api.requestRfqAccess(createdBot, {
        contactEmail: contact.email.trim() || undefined,
        contactWhatsapp: contact.whatsapp.trim() || undefined,
      })
      setAccessStatus(access.accessStatus)
      setAccessMessage(access.message)
      if (access.enrollment) setEnrollment(access.enrollment)
    } catch (e) {
      setConnectError(e instanceof ApiError ? e.message : String(e))
    } finally {
      setConnecting(false)
    }
  }

  /** Leave the wizard for the bot's page, carrying the create note along. */
  function finish() {
    if (!createdBot) return
    navigate(botPath(createdBot, needsPermit2 ? 'tools' : 'settings'), {
      state: { note: createNote, needsPermit2 },
    })
  }

  return (
    <div className="space-y-4">
      <h1 className="text-xl font-bold">Add a bot</h1>
      {rfqDefault && (
        <p className="text-sm text-muted">
          New bots quote Swap via RFQ, not the public ladder. The wizard
          connects the bot to Textile and files your access request for you.
        </p>
      )}
      <Steps
        current={step}
        labels={['Corridor', 'Spread', 'Sources', 'Name', 'Wallet', 'Connect']}
      />

      {step === 0 && !editingCustom && (
        <Card title="Which corridor should it quote?">
          {catalogWarning && (
            <div className="mb-3">
              <Banner tone="warning">{catalogWarning}</Banner>
            </div>
          )}
          <div className="space-y-3">
            {corridors.map((c) => (
              <label
                key={c.id}
                className={`flex items-center gap-3 rounded-lg border p-3 ${
                  c.pendingDeploy
                    ? 'cursor-not-allowed border-line-soft opacity-50'
                    : c.id === corridorId
                      ? 'cursor-pointer border-accent bg-accent-tint'
                      : 'cursor-pointer border-line-soft hover:bg-hover'
                }`}
              >
                <input
                  type="radio"
                  name="corridor"
                  checked={c.id === corridorId}
                  disabled={c.pendingDeploy}
                  onChange={() => setCorridorId(c.id)}
                  className="accent-[var(--tx-accent)]"
                />
                <span className="font-bold">{c.displayName}</span>
                <span className="text-sm text-muted">{c.networkLabel}</span>
                {c.pendingDeploy && (
                  <span className="text-xs text-faint">not deployed yet</span>
                )}
                <span className="ml-auto text-xs text-faint">chain {c.chainId}</span>
              </label>
            ))}

            {/* Custom: a pair the catalog doesn't ship. Selecting it and pressing
                Next opens the details form rather than advancing the wizard. */}
            <label
              className={`flex items-center gap-3 rounded-lg border p-3 ${
                isCustom
                  ? 'cursor-pointer border-accent bg-accent-tint'
                  : 'cursor-pointer border-line-soft hover:bg-hover'
              }`}
            >
              <input
                type="radio"
                name="corridor"
                checked={isCustom}
                onChange={() => setCorridorId(CUSTOM)}
                className="accent-[var(--tx-accent)]"
              />
              <span className="font-bold">Custom corridor</span>
              <span className="text-sm text-muted">
                Your own tokens, RPC and price feed
              </span>
            </label>
          </div>
          <div className="mt-4 flex items-center justify-between">
            <button
              className="text-xs text-muted underline disabled:opacity-40"
              onClick={() => setShowTemplate(!showTemplate)}
              disabled={!corridor}
            >
              {showTemplate ? 'Hide' : 'Show'} the config this writes
            </button>
            <Button
              variant="primary"
              onClick={() => (isCustom ? setEditingCustom(true) : setStep(1))}
              disabled={!corridorId}
            >
              Next
            </Button>
          </div>
          {showTemplate && corridor && (
            <pre className="mt-3 max-h-72 overflow-auto rounded-lg bg-canvas p-3 font-mono text-xs leading-relaxed">
              {corridor.tomlTemplate}
            </pre>
          )}
        </Card>
      )}

      {step === 0 && editingCustom && (
        <Card title="Custom corridor details">
          <div className="space-y-4">
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setCustomMode('fields')}
                className={`rounded-full px-3 py-1 text-sm ${
                  customMode === 'fields'
                    ? 'bg-accent text-on-accent'
                    : 'bg-hover text-muted'
                }`}
              >
                Enter the fields
              </button>
              <button
                type="button"
                onClick={() => setCustomMode('toml')}
                className={`rounded-full px-3 py-1 text-sm ${
                  customMode === 'toml'
                    ? 'bg-accent text-on-accent'
                    : 'bg-hover text-muted'
                }`}
              >
                Import stitch.toml
              </button>
            </div>

            {customMode === 'toml' ? (
              <TomlImport
                value={importedToml}
                error={importError}
                onChange={(next) => {
                  setImportedToml(next)
                  setImportError(null)
                }}
                onError={setImportError}
                onBack={() => setEditingCustom(false)}
                onNext={() => setStep(1)}
              />
            ) : (
              <>
            <Field
              label="Chain ID"
              hint="The EVM chain the pair trades on, e.g. 42220 for Celo."
            >
              <Input
                value={custom.chainId}
                inputMode="numeric"
                placeholder="42220"
                onChange={(e) => setCustom({ ...custom, chainId: e.target.value })}
              />
            </Field>

            <Field label="RPC URL" hint="An http(s) JSON-RPC endpoint for that chain.">
              <Input
                value={custom.rpcUrl}
                placeholder="https://forno.celo.org"
                onChange={(e) => setCustom({ ...custom, rpcUrl: e.target.value })}
              />
            </Field>

            <Field
              label="Reactor address"
              hint="SETTLEMENT_V3_FILLER_REACTOR on this chain — where the bot's orders settle. No default: a wrong or zero reactor posts orders that can never fill."
            >
              <Input
                value={custom.reactor}
                placeholder="0x…"
                onChange={(e) => setCustom({ ...custom, reactor: e.target.value })}
              />
            </Field>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_7rem]">
              <Field
                label="Collateral (soft) token"
                hint="The asset the bot buys low and sells high, e.g. cNGN."
              >
                <Input
                  value={custom.collateral}
                  placeholder="0x…"
                  onChange={(e) =>
                    setCustom({ ...custom, collateral: e.target.value })
                  }
                />
              </Field>
              <Field label="Decimals">
                <Input
                  value={custom.collateralDecimals}
                  inputMode="numeric"
                  onChange={(e) =>
                    setCustom({ ...custom, collateralDecimals: e.target.value })
                  }
                />
              </Field>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_7rem]">
              <Field
                label="Debt (stable) token"
                hint="The stable asset it quotes against, e.g. USDT."
              >
                <Input
                  value={custom.debt}
                  placeholder="0x…"
                  onChange={(e) => setCustom({ ...custom, debt: e.target.value })}
                />
              </Field>
              <Field label="Decimals">
                <Input
                  value={custom.debtDecimals}
                  inputMode="numeric"
                  onChange={(e) =>
                    setCustom({ ...custom, debtDecimals: e.target.value })
                  }
                />
              </Field>
            </div>

            <Field
              label="Price feed URL"
              hint="An http(s) endpoint returning { price, timestamp } — the debt-per-collateral mid the bot quotes around."
            >
              <Input
                value={custom.feedUrl}
                placeholder="https://api.textilecredit.com/price?chainId=42220&pair=cngn-usdt"
                onChange={(e) => setCustom({ ...custom, feedUrl: e.target.value })}
              />
            </Field>

            <div className="flex justify-between">
              <Button onClick={() => setEditingCustom(false)}>Back</Button>
              <Button
                variant="primary"
                onClick={() => setStep(1)}
                disabled={!isCustomComplete(custom)}
              >
                Next
              </Button>
            </div>
              </>
            )}
          </div>
        </Card>
      )}

      {step === 1 && (
        <Card title="Spreads">
          <p className="text-sm text-muted">
            How far from the mid the bot quotes. Pre-filled with this
            corridor&apos;s default; you can change it later in Settings.
          </p>
          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <SpreadField
              label="Buy spread"
              hint="How far below the mid the bot bids."
              value={spreads.buy}
              disabled={false}
              onChange={(v) => setSpreads({ ...spreads, buy: v })}
            />
            <SpreadField
              label="Sell spread"
              hint="How far above the mid the bot asks."
              value={spreads.sell}
              disabled={false}
              onChange={(v) => setSpreads({ ...spreads, sell: v })}
            />
          </div>
          <div className="mt-4 flex justify-between">
            <Button onClick={() => setStep(0)}>Back</Button>
            <Button
              variant="primary"
              onClick={() => setStep(2)}
              disabled={!spreadsOk(spreads)}
            >
              Next
            </Button>
          </div>
        </Card>
      )}

      {step === 2 && (
        <Card title="Price feed and RPC">
          <p className="text-sm text-muted">
            Use Textile&apos;s defaults for this corridor, or bring your own.
            Independent price sources make the market stronger, so this is a
            choice, not a hidden setting.
          </p>
          <div className="mt-4 space-y-5">
            <SourcePicker
              label="Price feed"
              hint="Where the bot reads the mid it quotes around."
              mode={sources.feedMode}
              defaultUrl={sources.feedDefault}
              url={sources.feedUrl}
              onMode={(feedMode) => setSources({ ...sources, feedMode })}
              onUrl={(feedUrl) => setSources({ ...sources, feedUrl })}
            />
            <SourcePicker
              label="RPC"
              hint="Where the bot reads chain state and sends transactions."
              mode={sources.rpcMode}
              defaultUrl={sources.rpcDefault}
              url={sources.rpcUrl}
              onMode={(rpcMode) => setSources({ ...sources, rpcMode })}
              onUrl={(rpcUrl) => setSources({ ...sources, rpcUrl })}
            />
          </div>
          <div className="mt-4 flex justify-between">
            <Button onClick={() => setStep(1)}>Back</Button>
            <Button
              variant="primary"
              onClick={() => setStep(3)}
              disabled={!sourcesOk(sources)}
            >
              Next
            </Button>
          </div>
        </Card>
      )}

      {step === 3 && (
        <Card title="Name it">
          <div className="space-y-4">
            <Field
              label="Bot name"
              hint="Lowercase letters, digits and single hyphens. This becomes the config directory and part of the container name, so it can't be changed later without recreating the bot."
            >
              <Input
                value={name}
                autoFocus
                placeholder="bot-a"
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field
                label="Contact email"
                hint="Used for the venue access request, so Textile can reach you."
              >
                <Input
                  value={contact.email}
                  inputMode="email"
                  placeholder="you@example.com"
                  onChange={(e) => setContact({ ...contact, email: e.target.value })}
                />
              </Field>
              <Field label="WhatsApp (optional)">
                <Input
                  value={contact.whatsapp}
                  inputMode="tel"
                  placeholder="+234…"
                  onChange={(e) =>
                    setContact({ ...contact, whatsapp: e.target.value })
                  }
                />
              </Field>
            </div>
            <div className="flex justify-between">
              <Button onClick={() => setStep(2)}>Back</Button>
              <Button
                variant="primary"
                onClick={() => setStep(4)}
                disabled={name.trim().length === 0}
              >
                Next
              </Button>
            </div>
          </div>
        </Card>
      )}

      {step === 4 && (
        <Card title="Set up the operator wallet">
          <div className="space-y-4">
            <SignerFields value={signer} onChange={setSigner} />

            <SignerConflictWarning chainId={chainId} signer={signer} />

            {rfqDefault ? (
              <p className="text-xs text-faint">
                Created stopped. Next, the wizard connects it to Textile. It
                starts quoting once Textile approves the request and the
                wallet is funded.
              </p>
            ) : (
              <>
                <Toggle
                  checked={start}
                  onChange={setStart}
                  label="Start it immediately"
                />
                {!start && (
                  <p className="text-xs text-faint">
                    Left off, the bot is created but stopped. On its page,
                    approve Permit2 for the input tokens (needs a little gas on
                    the operator wallet), then dry-run — that&apos;s the safer
                    order before the first live start.
                  </p>
                )}
              </>
            )}

            {error && <Banner tone="danger">{error}</Banner>}

            <div className="flex justify-between">
              <Button onClick={() => setStep(3)}>Back</Button>
              <Button
                variant="primary"
                busy={busy}
                onClick={() => void submit()}
                disabled={!isSignerComplete(signer)}
              >
                Create
              </Button>
            </div>
          </div>
        </Card>
      )}

      {step === 5 && (
        <Card title="Connect to Textile">
          <div className="space-y-4">
            <p className="text-sm text-muted">
              One click. Registers this bot&apos;s funding wallet with the venue
              and saves the credential, then files your access request with the
              contact details you gave. You never paste an id or key. Textile
              still has to approve the request before the bot receives Swap
              quotes.
            </p>
            {createdBot && (
              <p className="text-xs text-faint">
                Bot <span className="font-mono">{createdBot}</span> is created.
                {createNote ? ` ${createNote}` : ''}
              </p>
            )}
            {enrollment && (
              <Banner tone={enrollment.flagged ? 'warning' : 'success'}>
                Connected as{' '}
                <span className="font-mono">{enrollment.makerSlug}</span>
                {enrollment.corridors.length > 0
                  ? ` · corridors: ${enrollment.corridors.join(', ')}`
                  : ' · no corridor assigned yet'}
                {enrollment.flagged
                  ? '. This maker is flagged: no Swap quotes until Textile unflags you.'
                  : ''}
              </Banner>
            )}
            {accessStatus && (
              <Banner tone={accessTone(accessStatus)}>
                {accessCopy(accessStatus)}
                {accessMessage ? ` ${accessMessage}` : ''}
              </Banner>
            )}
            {connectError && <Banner tone="danger">{connectError}</Banner>}
            <div className="flex items-center justify-between">
              <button
                type="button"
                className="text-xs text-muted underline"
                onClick={finish}
              >
                Skip for now (connect later from Settings)
              </button>
              {accessStatus && !connectError ? (
                <Button variant="primary" onClick={finish}>
                  Continue
                </Button>
              ) : (
                <Button
                  variant="primary"
                  busy={connecting}
                  onClick={() => void connect()}
                >
                  {connectError ? 'Retry' : 'Connect to Textile'}
                </Button>
              )}
            </div>
          </div>
        </Card>
      )}
    </div>
  )
}

const MAX_TOML_BYTES = 64 * 1024

function chainIdFromToml(toml: string): number | undefined {
  const match = toml.match(/^\s*chain_id\s*=\s*(\d+)/m)
  if (!match) return undefined
  const value = Number(match[1])
  return Number.isInteger(value) && value > 0 ? value : undefined
}

function TomlImport({
  value,
  error,
  onChange,
  onError,
  onBack,
  onNext,
}: {
  value: string
  error: string | null
  onChange: (next: string) => void
  onError: (message: string | null) => void
  onBack: () => void
  onNext: () => void
}) {
  const ready = value.trim().length > 0 && value.length <= MAX_TOML_BYTES

  const onFile = async (file: File | undefined) => {
    if (!file) return
    if (file.size > MAX_TOML_BYTES) {
      onError(`File is larger than ${MAX_TOML_BYTES / 1024} KiB`)
      return
    }
    onChange(await file.text())
  }

  return (
    <>
      <p className="text-sm text-muted">
        Paste a stitch.toml from the corridor admin (or a shipped preset). The
        file is validated on the server before anything is written. It must not
        include a [signer] section — the next step collects the wallet.
      </p>
      <Field label="File">
        <input
          type="file"
          accept=".toml,text/plain,application/toml"
          className="text-sm"
          onChange={(event) => void onFile(event.target.files?.[0])}
        />
      </Field>
      <Field
        label="stitch.toml"
        hint="Or paste the file contents here."
      >
        <textarea
          value={value}
          rows={16}
          spellCheck={false}
          placeholder={'chain_id = 42220\nrpc_url = "https://…"\n…'}
          onChange={(event) => onChange(event.target.value)}
          className="w-full rounded-lg border border-line-soft bg-canvas p-3 font-mono text-xs leading-relaxed"
        />
      </Field>
      {error && <Banner tone="danger">{error}</Banner>}
      <div className="flex justify-between">
        <Button onClick={onBack}>Back</Button>
        <Button variant="primary" onClick={onNext} disabled={!ready}>
          Next
        </Button>
      </div>
    </>
  )
}

/**
 * The corridor template's defaults, read the same way `chainIdFromToml` does:
 * a regex over the toml the wizard is about to write. Values may carry a
 * trailing `# comment`, which the patterns stop before. First pool only —
 * a fresh corridor has exactly one.
 */
function defaultsFromToml(toml: string): {
  buyBps?: string
  sellBps?: string
  rpcUrl?: string
  feedUrl?: string
} {
  const num = (key: string) =>
    toml.match(new RegExp(`^\\s*${key}\\s*=\\s*([0-9]+(?:\\.[0-9]+)?)`, 'm'))?.[1]
  const str = (key: string, from = 0) =>
    toml.slice(from).match(new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, 'm'))?.[1]
  // [feed].url is the first `url =` after the [feed] header.
  const feedAt = toml.search(/^\[feed\]/m)
  return {
    buyBps: num('buy_offset_bps'),
    sellBps: num('sell_offset_bps'),
    rpcUrl: str('rpc_url'),
    feedUrl: feedAt >= 0 ? str('url', feedAt) : undefined,
  }
}

function spreadsOk(s: { buy: Spread; sell: Spread }): boolean {
  const ok = (v: string) => {
    const n = Number(v.trim())
    return v.trim() !== '' && Number.isFinite(n) && n >= 0
  }
  return ok(s.buy.value) && ok(s.sell.value)
}

function sourcesOk(s: SourcesState): boolean {
  const ok = (mode: 'default' | 'own', def: string, own: string) =>
    mode === 'default' ? def.trim() !== '' : isHttpUrl(own)
  return (
    ok(s.feedMode, s.feedDefault, s.feedUrl) &&
    ok(s.rpcMode, s.rpcDefault, s.rpcUrl)
  )
}

/** One source: Textile's default (shown, so the choice is informed) or your own. */
function SourcePicker({
  label,
  hint,
  mode,
  defaultUrl,
  url,
  onMode,
  onUrl,
}: {
  label: string
  hint: string
  mode: 'default' | 'own'
  defaultUrl: string
  url: string
  onMode: (mode: 'default' | 'own') => void
  onUrl: (url: string) => void
}) {
  const hasDefault = defaultUrl.trim() !== ''
  const row = (active: boolean, disabled = false) =>
    `flex items-start gap-3 rounded-lg border p-3 ${
      disabled
        ? 'cursor-not-allowed border-line-soft opacity-50'
        : active
          ? 'cursor-pointer border-accent bg-accent-tint'
          : 'cursor-pointer border-line-soft hover:bg-hover'
    }`
  return (
    <Field label={label} hint={hint}>
      <div className="space-y-2">
        <label className={row(mode === 'default', !hasDefault)}>
          <input
            type="radio"
            name={`source-${label}`}
            checked={mode === 'default'}
            disabled={!hasDefault}
            onChange={() => onMode('default')}
            className="mt-1 accent-[var(--tx-accent)]"
          />
          <span className="min-w-0">
            <span className="block font-bold">Textile default</span>
            <span className="block break-all font-mono text-xs text-muted">
              {hasDefault ? defaultUrl : 'No default for a custom corridor'}
            </span>
          </span>
        </label>
        <label className={row(mode === 'own')}>
          <input
            type="radio"
            name={`source-${label}`}
            checked={mode === 'own'}
            onChange={() => onMode('own')}
            className="mt-1 accent-[var(--tx-accent)]"
          />
          <span className="min-w-0 flex-1">
            <span className="block font-bold">My own</span>
            {mode === 'own' && (
              <Input
                value={url}
                placeholder="https://…"
                onChange={(e) => onUrl(e.target.value)}
              />
            )}
          </span>
        </label>
      </div>
    </Field>
  )
}

function accessTone(
  status: RfqAccessStatus,
): 'info' | 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'APPROVED':
      return 'success'
    case 'PENDING':
      return 'info'
    case 'REJECTED':
      return 'danger'
    default:
      return 'warning'
  }
}

function accessCopy(status: RfqAccessStatus): string {
  switch (status) {
    case 'APPROVED':
      return 'Access approved: this bot will receive Swap quotes.'
    case 'PENDING':
      return 'Access requested. Textile is reviewing it; the bot goes live once approved.'
    case 'REJECTED':
      return 'Access was declined. Contact Textile before continuing.'
    default:
      return 'Access not requested yet.'
  }
}

function Steps({ current, labels }: { current: number; labels: string[] }) {
  return (
    <ol className="flex items-center gap-2 text-sm">
      {labels.map((label, i) => (
        <li key={label} className="flex items-center gap-2">
          <span
            className={`flex size-6 items-center justify-center rounded-full text-xs font-bold ${
              i <= current ? 'bg-accent text-on-accent' : 'bg-hover text-faint'
            }`}
          >
            {i + 1}
          </span>
          <span className={i === current ? 'font-bold' : 'text-muted'}>{label}</span>
          {i < labels.length - 1 && <span className="text-faint">→</span>}
        </li>
      ))}
    </ol>
  )
}
