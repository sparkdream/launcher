# SparkDream Chain Launcher — Design & Implementation Plan

Status: draft — 2026-07-04 (assumptions source-verified against the chain
repo and console-air; see §12 for resolutions and remaining chain-repo work);
third-party join design added 2026-07-14 (§5 "Public peering", "Join mode"; M8)

A web app that launches a complete SparkDream chain (headscale mesh, N validators,
M sentries, block explorer, chain frontend) onto Akash Network with minimal user
input. Runs identically as a local container or as an Akash deployment. Akash
transactions are signed by the user's Keplr wallet in the browser; all
post-deploy orchestration (genesis upload, config surgery over SSH, chain start)
is performed by the launcher's own backend.

Source material:
- Manual process: `deploy/docs/DEPLOYMENT.md` in the chain repo
- Config templates: `deploy/config/` in the chain repo (chain.env,
  `template/*.toml.{validator,sentry}`, per-network SDLs, `mesh/`)
- Akash lifecycle reference: console-air, a fork of
  [Akash Console](https://github.com/akash-network/console) (see §9 for
  what we reuse)

---

## 1. Goals

1. **One-click-ish launch**: fill in chain identity, token, accounts, and
   topology (~2 minutes), sign ~6 Keplr transactions as they come due, watch
   a progress board for ~10–15 minutes, end with a running chain and live
   endpoint links.
2. **Configurable topology**: N validators, M sentries, sentry→validator
   mapping, plus explorer/frontend/hub on or off.
3. **Configurable chain parameters** with strong per-network-type defaults
   (devnet / testnet / mainnet profiles).
4. **Automatic provider selection**: audited providers, lowest price, uptime
   floor, operator preference list, anti-affinity between chain roles.
5. **Resumable**: every launch is a checkpointed state machine driven by a
   declarative spec. A failure at step 14/20 resumes, never restarts.
6. **Dual deployment mode**: the launcher itself runs locally (Docker) or on
   Akash — same image, same UI.
7. **Day-2 operations** (later milestone): fleet status, logs, escrow top-up,
   image upgrades, node restart, per-component relaunch and close, teardown.
8. **Wallet-scoped UI** (console-air pattern): everything the UI shows is
   keyed to the connected Keplr Akash account. Connect a wallet that has
   launched a fleet → land on that fleet's dashboard with live component
   status and per-component actions; connect a fresh wallet → land on the
   wizard.

9. **Third-party joiners** (later milestone, M8): a launched chain is
   joinable. Sentries advertise a real public peer address, the dashboard
   exports a **join bundle**, and an independent operator runs their own
   launcher instance in **join mode** to deploy a sovereign
   headscale/sentry/validator set against the live chain, then promote it
   to a bonded validator (§5 "Public peering & the join bundle", "Join
   mode").

Non-goals (v1): **multi-party** coordinated genesis (collecting gentxs from
other people: the single operator signing their own gentxs with a hardware
wallet IS supported, §3 "Operator keys"; joining an existing chain
*post-genesis* is goal 9, not a genesis concern), TMKMS automation (we pause
and hand off), cosmovisor / gov-upgrade automation (coordinated halt-height
upgrades are guided, not automatic, §5 "Node upgrades"), archive-node /
Arweave archival automation.

---

## 2. Architecture

```
┌────────────────────────── launcher container ──────────────────────────┐
│                                                                        │
│  React UI (Vite build, served statically)                              │
│   • wizard, progress board, fleet dashboard                           │
│   • Keplr: connect, sign cert/deployment/lease txs, broadcast         │
│                                                                        │
│  Conductor (Node backend, Fastify + WebSocket)                         │
│   • launch-spec validation, defaults, profiles                        │
│   • keygen + genesis + config rendering (sparkdreamd via child        │
│     process; binary baked into the launcher image)                    │
│   • unsigned tx construction (deposits, deployments, leases)          │
│   • bid polling, provider policy engine, lease/manifest via           │
│     direct mTLS to provider hostUri (see §9)                          │
│   • SSH orchestrator (ephemeral per-launch keypair)                   │
│   • state machine + checkpoint store (SQLite)                         │
│                                                                        │
│  SQLite state db  (+ optional litestream → S3 when deployed on Akash) │
└────────────────────────────────────────────────────────────────────────┘
          │                        │                         │
          ▼                        ▼                         ▼
   Akash chain REST         Console public API        deployed containers
   (txs, bids, leases)      (provider metadata,       (SSH via forwarded
   via user-chosen RPC       audited flag, uptime)     ports; headscale,
                                                       validators, sentries)
```

### Signing model (Keplr, self-custody)

The conductor never holds AKT funds or the user's chain accounts. Split of
responsibilities:

- **Browser (Keplr)** signs and broadcasts: `MsgCreateCertificate` (once per
  wallet), batched `MsgCreateDeployment` (one tx for all components), batched
  `MsgCreateLease` (one tx after bid selection), escrow `MsgAccountDeposit`
  top-ups, `MsgCloseDeployment` on teardown. The conductor builds each unsigned
  tx and hands it to the browser over the API; the browser returns the tx hash;
  the conductor confirms inclusion by polling the RPC.
- **Conductor** holds only operational secrets scoped to this launch:
  - the mTLS **certificate PEM + key** (needed server-side to PUT manifests and
    read logs/status directly against provider APIs). The cert only authenticates
    provider-API access for deployments owned by the wallet — it cannot move
    funds.
  - the ephemeral **SSH keypair** for node configuration.
  - generated **chain keys** (consensus keys, node keys, account mnemonics)
    until the user downloads them; see §3.

Expected signature count for a full launch: **5** — cert, headscale deployment,
headscale lease, batched node deployments, batched node leases — plus 1 at the
end for the step-20b persist (skippable in devnet, required for
testnet/mainnet), plus 1 if a fee-denom deposit tx is needed first, plus 1
per validator for external-operator gentxs (§3 — these sign against the NEW
chain, not the compute network, and happen during Phase A). The first three
happen in the opening minutes; the node deployment/lease pair comes after
headscale is up and configured (~5–10 min later, longer if DNS is manual).
The UI surfaces each as a blocking banner, so the user can walk away between
them but not skip them.

**Exception: unattended recovery (opt-in, 2026-10).** A wallet may grant a
key the conductor holds (one per wallet, `secrets/unattended-<owner>.mnemonic`)
`GenericAuthorization` for exactly `MsgCreateDeployment`,
`MsgUpdateDeployment`, `MsgCloseDeployment` and `MsgCreateLease`, plus a fee
allowance restricted to `MsgExec`, both expiring (30 days from the System
panel; revocable there). Every grant goes to a fresh key
(`unattended-<owner>.next.mnemonic`, adopted once its grant is on chain;
the old key is renamed `.retired-<time>`, never deleted) and withdraws what
the current key holds in the same tx. The same granter/grantee pair is
never granted twice because of a feegrant bug: `MsgRevokeAllowance` leaves
the allowance's expiry-queue entry behind (the keeper builds its key with
granter and grantee swapped), and on that date the end-blocker deletes
whatever allowance the pair holds by then (November 2026: "no fee
allowance" every few days after renewals). The msgs are built from what the
chain holds: a revoke names only the grants still there (a missing one
fails the whole tx), and a grant is refused while the chain cannot be read. The conductor then signs, as `MsgExec` with the
owner as fee granter, only the pending txs of ops that a fleet's
auto-recovery started (`auto: true` on the op), only those four msg types,
only for the owner's own deployments, and only while new deployments'
deposits stay under the wallet's daily cap (`unattended.ts`
`unattendedBlocker`). The key holds no funds of its own and cannot send
tokens. See "Unattended recovery" under §5.

### Dual-mode launcher

Same image, two run modes:

- **Local**: `docker run -p 8080:8080 sparkdreamnft/launcher` (or compose).
  State on a bind mount. Recommended for mainnet launches.
- **On Akash**: deployed with its own SDL, persistent volume for SQLite, and
  optional litestream env vars (same pattern as headscale) so launcher state
  survives provider migration. Fronted by Cloudflare like the other services.

**Auth (required in Akash mode, optional locally)**: wallet-based. The UI asks
Keplr to `signArbitrary` a server nonce; the conductor verifies the signature
and checks the address against an `OPERATOR_ADDRESSES` allowlist env var.
No passwords to manage, and the entity who can operate the launcher is exactly
the entity who can sign for the deployments anyway.

**Wallet-scoped views**: the connected Keplr account is also the UI's data
scope, as in console-air. Launches, fleets, and pending txs are stored keyed
by owner address; on connect (or account switch via Keplr's
`keplr_keystorechange` event) the UI re-queries `/api/fleet` for that owner
and routes accordingly — existing fleet → dashboard, in-flight launch →
progress board at its current step, nothing → wizard. The conductor
reconciles its SQLite view against the chain's owner-scoped deployment list
(LCD `deployments/list?filters.owner=…`) so closed-out-of-band deployments
show as such; on-chain deployments the launcher didn't create appear in a
read-only "unmanaged" section (close is still offered — it's just a
signature — but relaunch is not, since the launcher has no spec or node data
for them).

**Scoping rule**: the owner address is always derived server-side from the
authenticated wallet session (in unauthenticated local mode, from the single
connected wallet), never from a client-supplied parameter. This matters
because some fleet actions mutate over SSH with *no* Keplr signature
(restart, log access, relaunch preparation) — they are not self-protecting
the way signed txs are, so they require the session owner to match the
fleet's owner in every mode, including local.

### Security model by mode

| | Local | On Akash |
|---|---|---|
| Wallet keys | Keplr only, never leave browser | same |
| SSH key, mTLS cert | on your machine | on provider disk (encrypted at rest, see below) |
| Generated mnemonics / consensus keys | on your machine until downloaded | transit + rest on an untrusted provider |
| Suitable for | anything incl. mainnet | devnet / testnet |

At-rest encryption: conductor encrypts secret columns with a key derived from
`LAUNCHER_SECRET` (env var set at deploy time). This protects the litestream
replica and casual disk access; it does **not** protect against a malicious
provider reading container memory. The wizard shows a clear warning when
`networkType=mainnet` and the launcher detects it is running on Akash
(env flag), recommending local mode and external TMKMS.

---

## 3. Key generation & custody

All generated locally in the conductor (sparkdreamd binary baked into the
image):

| Key | Purpose | Custody |
|---|---|---|
| `node_key.json` × (N+M) | node IDs — known **before** deploy, enabling pre-rendered `persistent_peers` | uploaded to nodes; kept in state db |
| `priv_validator_key.json` × N | consensus signing | **softsign mode**: uploaded to validator. **tmkms mode**: never uploaded; handed to user |
| account mnemonics (generated validator operator accounts, any "generate for me" initial accounts) | genesis allocations, gentxs | shown once in UI + downloadable encrypted bundle; flagged for sweep/rotation after launch. **Not created at all** for external-operator validators and address-only initial accounts — a hardware-custody mainnet launch generates zero mnemonics |
| SSH keypair (ed25519, per launch) | node orchestration | conductor state db |
| age keypair | headscale backup encryption | public key into SDL; private key shown once for offline stash |

**Key-security modes** (wizard choices, defaulted by network type). Two
independent axes:

*Consensus keys* (`security.keyMode`) — who signs blocks:

- `softsign` (default devnet/testnet): consensus keys live in the validator
  containers. True one-click.
- `tmkms` (recommended mainnet): launcher does everything up to chain start,
  then **pauses** at a checkpoint with a **guided signer setup** for the
  user's local machine (§5 step 19). Consensus keys are exported to the
  user, never uploaded. The launcher can generate every input the signer
  needs — it just can't (and shouldn't) run it: the whole point is that the
  signing box is hardware the launcher never touches.
  With a pre-existing key (a hardware HSM that already holds one),
  `topology.validators.consensusPubkeys` pins the device's pubkey per
  validator: the gentx is built with it, no consensus private key ever
  exists launcher-side, and the guided setup configures the signer's
  provider instead of importing a generated key.

*Operator keys* (`topology.validators.operators`) — who owns the stake:

- `generated` (default devnet/testnet): the conductor creates operator
  accounts in a local keyring and signs the gentxs itself (§5 step 3).
  Simple, but the mnemonics exist on the launcher until swept.
- `external` (recommended mainnet): the user supplies operator **addresses**
  (Keplr accounts, hardware-backed or not); the conductor funds them at
  genesis and **pauses per validator for a browser-signed gentx** (§5 step
  3b). The operator key never exists outside the user's wallet. Works with
  Ledger: a gentx is offline-signed with account number 0 / sequence 0 (the
  SDK's height-0 verification convention), Keplr supplies
  `SIGN_MODE_LEGACY_AMINO_JSON` for Ledger accounts (the Ledger Cosmos app
  supports `MsgCreateValidator`), and the new chain is pre-registered in
  Keplr via `experimentalSuggestChain` — Keplr accepts a suggested chain
  whose endpoints aren't live yet, and signing never queries the chain.

`tmkms` + `external` operators + address-only initial accounts is the full
mainnet custody posture: no consensus key, operator key, or funded mnemonic
ever exists on the launcher or a provider. What the launcher still holds —
node keys, the SSH keypair, the mTLS cert — is operational, not monetary.

---

## 4. Launch spec (`launch.yaml`)

The wizard is a form that produces this document; the conductor only ever
executes a spec. Specs are importable/exportable → reproducible launches,
diffable, and the natural home of the provider preference list.

```yaml
version: 1
network:
  name: sparkdream            # → chainId sparkdream-1, monikers sparkdream-val-0…
  type: testnet               # devnet | testnet | mainnet → defaults profile
  chainIdSuffix: 1            # bump for relaunches: sparkdream-2
  bech32Prefix: sprkdrm       # must match the binary's baked-in prefix;
                              # the conductor fails fast on mismatch

# join:                            # presence flips the launch into JOIN MODE
#   chainId: sparkdream-1          # (§5 "Join mode"): deploy a sovereign
#   genesisUrl: https://…/genesis  # sentry/validator set onto an EXISTING
#   genesisSha256: <hex>           # chain instead of creating one. The fields
#   peers:                         # mirror the origin fleet's join bundle
#     - <node_id>@<host>:<port>    # 1:1, so its values paste straight in.
#   stateSyncRpcs:                 # genesisSha256 (canonical key-sorted JSON,
#     - https://rpc.…/             # required for mainnet) makes the genesis
#     - http://…:31235             # host untrusted for integrity. Join mode
#                                  # forbids genesis-shaping fields (accounts.
#                                  # initial, chainParams except consensus +
#                                  # validatorDefaults); token stays (it
#                                  # renders min gas price and is verified
#                                  # against the fetched genesis); network.
#                                  # name still names the fleet + monikers,
#                                  # chainIdSuffix is ignored.

token:
  baseDenom: uspark.sparkdreamtest   # bond + fee denom (bondDenom override allowed)
  displayDenom: SPARK
  exponent: 6
  minGasPrice: "25000"               # in baseDenom, per gas
  # dreamDenom: udream.sparkdreamtest  # coordination token; the chain fixes the
  #                                    # prefix ("udream.<suffix>") — defaults to
  #                                    # udream. + the bond denom's suffix
  # dreamDisplayDenom: DREAM           # dream display name, like displayDenom
  # chain identity rules (validate-spec enforces): baseDenom matches
  # u<2-5 letters>.<3-16 char suffix>; display symbols are 3-8 chars [A-Z0-9]

accounts:
  initial:
    - name: treasury
      address: sprkdrm1...           # or generate: true
      amount: "500000000000000"
    - name: team
      generate: true
      amount: "100000000000000"
      member: true                   # seed as an active genesis member (x/rep +
                                     # blank x/season profile); true → the reference
                                     # network's core founding member shape, or pick:
                                     #   member: { trustLevel: provisional,   # new|provisional|
                                     #             dreamBalance: "2000000000" }  # established|trusted|core
                                     # (defaults per level come from the reference
                                     # network's seeds). Omit for non-person accounts
                                     # (treasury, operators). Reference-genesis member
                                     # seeds never carry over — membership is spec-driven.
      council:                       # seat on the founding governance councils:
        founder: true                # written to x/commons founding_members, which
        displayName: Team            # overrides the image's compiled-in founders
        handles: [team]              # (GenesisNames). Exactly one council account
                                     # sets founder: true; displayName defaults to
                                     # the capitalized account name, handles to none
                                     # (claimed at genesis, first becomes primary).
                                     # council: true takes the defaults. Without any
                                     # council accounts the compiled-in founder
                                     # addresses must be present in accounts.initial
                                     # or the chain starts with no councils at all.
  validatorSelfDelegation: "1000000000000"

topology:
  validators:
    count: 2
    operators: generated             # or a list of external addresses, one per
                                     # validator — gentxs then signed in the
                                     # browser (hardware-wallet capable, §3):
    # operators: [sprkdrm1aaa..., sprkdrm1bbb...]
    # consensusPubkeys: [k0, k1]     # tmkms only: pre-existing consensus pubkeys
                                     # (base64 ed25519, one per validator) for a
                                     # signer that already holds its key, e.g. a
                                     # hardware HSM. Pinned in the gentx; no
                                     # consensus private key exists launcher-side
  sentries:
    count: 2
    mapping: round-robin             # or explicit [[0],[1]] sentry→validators
  components:                        # non-node services
    explorer: { enabled: true, domain: explorer.sparkdream.io }
    frontend: { enabled: true, domain: app.sparkdream.io }
      # optional anonymous-action prover pins (ZK_ASSETS_URL / ZK_VERSION /
      # ZK_DIGESTS): one chain release's build/zk/<version>/ from the chain
      # repo's prepare-release.sh, digests = its manifest.json "files" (all
      # four; needs version). Unset, the UI follows the node's version and
      # trusts that release's own manifest.
      # prover: { version: v1.0.53, digests: { shield.wasm: <sha256>, ... } }
      # optional archive mirror card on the UI's status page
      # (ARCHIVE_MIRROR_STATUS_URL): the public address of the status.json
      # the chain's off-fleet archive mirror publishes (archive-mirror.sh in
      # the chain repo), with rebuild-status.json beside it. On a running
      # fleet, upgrade the frontend after adding this.
      # archiveMirrorStatusUrl: https://my-bucket.4everbucket.com/mirror/<chain id>/status.json
      # optional member image uploads (IMAGE_S3_* / IMAGE_PUBLIC_BASE /
      # IMAGE_PRECHECK_*): the UI stores a member's picture in this bucket
      # once the fleet's scanner has cleared it, so it needs the scanner
      # component; the launcher makes the pre-check token both share
      # (secrets/scanner.json) and gives it to the scanner as
      # CS_PRECHECK_TOKEN. Use a bucket of its own: its objects are public.
      # On a running fleet, upgrade the scanner and the frontend after
      # adding this: the scanner's deployment is updated in place (its
      # volume is kept) and the frontend's is rendered again.
      # imageUploads: { endpoint: https://endpoint.4everland.co, bucket: my-images,
      #   publicBase: https://my-images.4everbucket.com, accessKeyId: <id>,
      #   secretRef: "env:IMAGE_S3_SECRET" }   # or secret:<file in secrets/>
      # inside imageUploads, copyMaxBytes: the largest full-size file kept
      # for a permanent copy to be made from (default 4 MiB; the chain
      # allows 10 MiB a file at launch). One number sets the UI's
      # IMAGE_COPY_MAX_BYTES, the scanner's CS_PRECHECK_MAX_BYTES and the
      # request body both ingresses accept (1 MiB when left alone). After
      # changing it, upgrade the scanner and the frontend.
      #   copyMaxBytes: 10485760
      # inside imageUploads, optional settings for permanent copies. A
      # member requests one on chain (x/storage) and an approved storage
      # operator makes it, so the frontend needs no wallet or fee here.
      # disabled: true stops the frontend offering new copies; gateway is
      # where copies and ar:// images are read from (also given to the
      # scanner).
      #   arweave: { disabled: false, gateway: "https://arweave.net/{id}" }
    hub:      { enabled: false }     # landing page usually already live
  publicEndpoints:                   # sentry-0 serves these via accept-domain
    api: api.sparkdream.io           # ingress (LCD 1317; flips the sentry's
    rpc: rpc.sparkdream.io           # app.toml [api] on) — required by frontend
  headscale:
    domain: headscale.sparkdream.io
    backup:                          # required for mainnet, optional otherwise
      s3: { endpoint: ..., bucket: ..., region: auto, accessKeyId: ..., secretRef: ... }

providers:
  policy:
    auditedOnly: true
    minUptime7d: 0.95
    maxPriceMultiplier: 2.0          # vs median bid, sanity ceiling
    preference: []                   # ordered provider addresses, tried first
    antiAffinity: off                # off | preferSpread | strict (distinct providers)
    manualBid: false                 # true: pick every placement by hand (§6.6)
  exclude: []                        # fleet-wide: providers no component may use
  components:                        # per-component exclusions, merged over the
    headscale:                       # fleet-wide list. Entries: akash1... owner
      exclude: ["provider-host"]     # address (exact) or hostname fragment
    # sentries:                      # (case-insensitive substring of the
    #   exclude: []                  # provider's hostUri hostname)
    #   manualBid: true              # overrides policy.manualBid for this group
    # validators: { exclude: [] }
  escrow:
    targetRunwayDays: 30             # sizes the initial deposit per deployment

chainParams:                         # everything optional — overrides on top of the
                                     # vendored reference genesis for the network type
                                     # (chain repo deploy/config/network/<type>/genesis.json)
  consensus: { timeoutCommit: 3s }   # config.toml timing; profile provides the default
  staking:   { unbondingTime: 1814400s, maxValidators: 100 }
  gov:       { votingPeriod: 172800s, minDeposit: "10000000000" }
  mint:      { inflationMin: 0.02, inflationMax: 0.05, goalBonded: 0.67 }
  distribution: { communityTax: 0.15 }
  slashing:  { signedBlocksWindow: 100, minSignedPerWindow: 0.5,
               downtimeJailDuration: 600s,
               slashFractionDowntime: 0.01, slashFractionDoubleSign: 0.05 }
  validatorDefaults: { commissionRate: 0.05, commissionMaxRate: 0.20,
                       commissionMaxChangeRate: 0.01 }  # gentx flags; profile default

images:                              # pinned versions; profile supplies latest-known
  sparkdreamd: sparkdreamnft/sparkdreamd-testnet-ssh:v1.0.24
  headscale:   sparkdreamnft/headscale:v0.28.0
  explorer:    sparkdreamnft/explorer:v...
  frontend:    sparkdreamnft/frontend:v...

security:
  keyMode: softsign                  # softsign | tmkms
  sshPublicKey: null                 # null → launcher generates ephemeral keypair

infra:
  akashNetwork: mainnet              # the Akash network paying for compute
  rpcEndpoint: null                  # null → default public RPC
  cloudflare:                        # optional DNS automation
    apiTokenRef: env:CF_API_TOKEN
    zone: sparkdream.io
  resources:                         # per-role overrides; profile defaults shown
    validator: { cpu: 1, memory: 8Gi,
                 storage: { root: 5Gi, data: 50Gi, persistent: true, class: beta3 } }
    sentry:    { cpu: 2, memory: 8Gi,
                 storage: { root: 5Gi, data: 20Gi, persistent: true, class: beta3 } }
    # the data volume mounts at /root/.sparkdream (matches the source SDLs;
    # TS_STATE_DIR lives on it, so tailnet identity survives restarts).
    # persistent is required for validators and sentries
  roleSizes: { validator: large }     # size tier for every node of a role
                                     # (the launch wizard's size pickers)
  nodeSizes: { sentry-0: large }      # per-node size tier (small | standard |
                                     # large), overriding resources for that
                                     # node; standard = the profile defaults.
                                     # The fleet view's resize… sets it (§5
                                     # "Node resize")
  sentrySettings: { pruning: default, snapshotInterval: 1000, stateSync: false }
                                     # stateSync serving stays off at genesis
                                     # (no snapshots exist yet); snapshot
                                     # production is on so later joiners can sync
```

Validation happens in a shared `@sparkdream/launch-spec` package (zod schema)
used by both UI and conductor.

---

## 5. Orchestration state machine

One launch = one row in `launches`; steps in `launch_steps`
(`id, launch_id, name, status, started_at, finished_at, output_json, error`).
Every step is **idempotent** — it checks observable state ("does this
deployment already exist on-chain?", "is the file already on the node?")
before acting, so resume is always safe. UI subscribes over WebSocket.

### Phase A — PREPARE (local, no chain interaction)

1. `validate-spec` — schema + cross-field checks (denoms consistent, mainnet
   requires backup creds, allocations ≥ self-delegations, validators and
   sentries keep `persistent: true` storage, external operator list length =
   validator count with addresses matching the chain's bech32 prefix;
   mainnet warns on `generated` operators…).
2. `generate-keys` — SSH keypair, age keypair, node keys ×(N+M), consensus
   keys ×N, mnemonics for `generate: true` accounts.
3. `build-genesis` — `sparkdreamd init` per node home; overlay the vendored
   reference genesis for the network type (module params, identity, denom
   metadata and other bootstrap state, denoms rewritten to the spec's; gentxs,
   accounts/balances, membership and the distribution fee pool stay
   launcher-built); seed `member: true` accounts into x/rep + x/season; add
   genesis accounts; apply `chainParams` overrides onto genesis JSON; then
   gentxs by operator mode (§3):
   - `generated` operators: `gentx` per validator, signed locally with the
     conductor's keyring (we hold every operator key — this is
     single-operator genesis, not multi-party collection);
   - `external` operators: step 3b pauses for browser signatures.
   Finally `collect-gentxs`; `validate-genesis`; distribute.
3b. *(external operators only)* `await-gentxs` — one pause per validator,
   served by a gentx variant of the signing loop (§8): the conductor builds
   the `MsgCreateValidator` sign doc (operator address, that validator's
   consensus pubkey from its home, self-delegation, commission from
   `validatorDefaults`, moniker; chain-id = the NEW chain, account number 0,
   sequence 0, zero fee); the UI pre-registers the new chain in Keplr via
   `experimentalSuggestChain` (endpoints may point at the not-yet-live
   sentry domains) and signs — amino mode for Ledger accounts, direct
   otherwise. The conductor verifies the returned signature against the
   operator address and the sign doc before accepting the gentx into the
   collection; a bad signature re-pauses rather than poisoning genesis
   (signature failures at InitChain brick block 1 — see the chain repo's
   gentx-hash guard war story).
   **Offline signing variant** (operator key on an airgapped machine, no
   browser wallet): the pending-gentx endpoint also serves the sign doc as
   an unsigned proto-JSON tx plus the exact
   `sparkdreamd tx sign --offline --sign-mode amino-json` command (account
   number and sequence filled in); the user signs it on the airgapped
   machine and pastes the signed tx back. The conductor converts it into
   the same amino sign-response shape ("expected doc + the signer's
   fee/memo": tampered messages fail signature verification by
   construction) and runs it through the identical verify-then-assemble
   path — the pasted messages never enter genesis, only the
   conductor-built ones do. The same paste-back works for join mode's
   promote-validator and the unjail op, which ride the same gentx loop.
   Two account-number notions, deliberately kept apart:
   - the **sign-doc account number is pinned to 0 and MUST NOT be
     user-configurable**: the SDK's ante handler verifies all height-0
     signatures against account number 0 regardless of the account's
     assigned number (`x/auth/ante/sigverify.go`) — any other value bricks
     the chain at block 1;
   - **which wallet account signs is entirely the user's choice**: operators
     are specified as addresses, so any Keplr/Ledger account at any BIP-44
     derivation index can back any validator — the wallet resolves the
     derivation, the conductor only checks that the signature matches the
     address.
4. `render-configs` — from `deploy/config/template/*.toml.{validator,sentry}`
   (vendored into the launcher). Node IDs are known now, but **tailnet IPs are
   not** (assigned by headscale in Phase E), so peer wiring renders in two
   stages:
   - sentry `persistent_peers` = `<validator_node_id>@127.0.0.1:<tunnelPort>`
     for each fronted validator (fully renderable now — local tunnel address,
     no IP needed) **plus every other sentry** at
     `<sentry_node_id>@<SENTRY_TAILNET_IP>:26656` (placeholder, resolved in
     Phase E step 18). The sentry layer is a full mesh: validators run
     `pex = false` and peer only through their own sentries, so without the
     sentry mesh any mapping with disjoint sentry sets (round-robin with
     more than one validator) splits the network into islands that can
     never reach consensus. `private_peer_ids` lists **every** validator's
     node ID; `unconditional_peer_ids` pins the whole fleet (validators +
     fellow sentries) against peer-slot eviction
   - validator `persistent_peers` = `<sentry_node_id>@<SENTRY_TAILNET_IP>:26656`
     — rendered with a placeholder here, resolved in Phase E step 18b
     (public sentry endpoint when reachable, the dial-out tunnel otherwise;
     see 18b); `unconditional_peer_ids` pins its sentries. Its SDL carries
     `TS_TUNNEL_PEER=16657:<first sentry tailnet IP>:26656` (placeholder,
     resolved by persist-start) so a container restart re-creates that tunnel
   - tunnel port allocation: sentry *s* → validator *v* uses `16656 + v`
     (`TS_TUNNEL_n=<port>:<validator_tailnet_ip>:26656`, IP patched in Phase E)
   - validator quirks baked in: `priv_validator_laddr = tcp://127.0.0.1:26660`
     (keepalive proxy backend), `allow_duplicate_ip = true` (all sentries
     arrive as 127.0.0.1 through socat)
   - `app.toml`: min gas price, pruning, snapshots per spec
5. `package-node-data` — one `node-data.tgz` per node (config + keys +
   genesis).
6. `render-sdls` — from vendored SDL templates: image tags, resources
   (including the persistent `data` volume — `persistent: true`,
   `class: beta3`, mounted at `/root/.sparkdream` — per the source SDLs),
   `SSH_PUBLIC_KEY`, `WAIT_FOR_CONFIG=true`, per-node `TS_AUTHKEY`
   placeholder (filled in Phase C), `accept:` hostnames for public services,
   pricing denom.
7. `estimate-costs` — median market prices per profile → show total + needed
   escrow before any signature.

**Checkpoint: user reviews summary + downloads key bundle → clicks Launch.**

### Phase B — CERTIFICATE (1 Keplr signature, once per wallet)

8. `ensure-certificate` — reuse valid stored cert, else generate PEM
   (chain-sdk `certificateManager`) and have the browser sign
   `MsgCreateCertificate`. Cert+key stored (encrypted) in conductor.

### Phase C — HEADSCALE

9. `deploy-headscale` — unsigned `MsgCreateDeployment`→ browser signs; poll
   bids; policy engine picks provider; browser signs `MsgCreateLease`;
   conductor sends manifest; wait for lease `available`.
   *(Headscale is deployed alone first because every other node's SDL needs
   its URL + auth keys; its lease is a 1-signature-pair mini-launch. If DNS
   automation is off, this phase pauses with "create this A record / set
   SSL=Flexible / enable WebSockets" instructions and a re-check button.)*
10. `configure-headscale` — over SSH: `sed` the `server_url` to the public
    domain, `kill 1`; `headscale users create`; mint per-node reusable
    preauth keys (one per validator/sentry + one spare `home` key surfaced to
    the user for TMKMS/archive machines).
11. `seed-headscale-backup` (runs whenever `topology.headscale.backup` is
    set) — litestream already streams the database (age-encrypted) under the
    fleet's prefix, `backup.s3.path`, default
    `sparkdream-launcher/<chain-id>/headscale`, so fleets can share a bucket.
    This step uploads the static keys litestream cannot replicate (noise +
    DERP) once, as `<prefix>/state-keys.tar.age`, which the entrypoint
    restores on a fresh volume. The upload runs inside the headscale
    container (its image has `age` and `s5cmd`) on the env its SDL carries,
    so the S3 secret never appears on a command line. Until 2026-10 this
    step stopped at a local archive, which would have restored the database
    but not the keys, locking every client out.

    **Turning backup on later** (`mesh-backup` op, headscale row
    "back up mesh…"): the form takes endpoint, bucket, region, access key
    and secret. The secret is written to the launch's secrets as
    `secret:s3-backup` (`secretRef` accepts `env:NAME` or `secret:name`), and
    a blank secret reuses the one another fleet of the same wallet holds for
    that access key. Steps: `update` adds the backup env to the running
    headscale's own SDL (one `MsgUpdateDeployment`, same volume, so its
    database and keys stay), `seed` uploads the keys as above (a bucket that
    refuses the credentials pauses with its error), `verify` lists the
    prefix until both `state-keys.tar.age` and a litestream snapshot are
    there. Until `verify` passes the backup is marked unverified
    (`mesh-backup-unverified:<launch>`): the fleet card says so and offers
    the action again, a headscale relaunch warns, and auto-recovery will not
    relaunch headscale on it. Abandoned before `update`, the op puts the
    spec's backup and the previous secret back; after it, headscale already
    runs with the new settings, so they stay, still unverified.

    **Shared mesh** (`topology.headscale.reuseFleet`): a fleet can attach to
    an existing fleet's headscale instead of deploying its own — the use
    case is one tmkms signer machine serving several fleets, since a single
    tailscale login only reaches one mesh. The spec names the owning fleet
    (launch id or unique network name, same launcher instance and wallet;
    resolved at launch creation, which also fills `domain` from the owning
    fleet so SDL env and the tmkms panel render normally). Phase C then
    attaches instead of deploying: step 9 verifies the owning fleet's
    headscale lease + `/health` and returns it with `price: "0"` and
    `reused: true` (two fewer signatures — no headscale deployment or
    lease); step 10 skips the `server_url` restart (it would blip every
    fleet on the mesh) and just creates this fleet's own user + preauth
    keys; step 11 is skipped (the owning fleet backs up the mesh, and
    validateSpec rejects `backup` alongside `reuseFleet`). The borrowed
    headscale never becomes a fleet component here — nothing to close,
    bill, estimate, or health-check — and relaunch ops mint their preauth
    keys against the owning fleet's lease. In return the owning fleet's
    shutdown, and closing its headscale component, are refused while any
    sharing fleet is live ("shut those fleets down first").

### Phase D — NODE DEPLOYMENTS (2 Keplr signatures total)

12. `create-deployments` — inject headscale URL + per-node `TS_AUTHKEY` into
    the node SDLs; **one batched tx** with `MsgCreateDeployment` for all
    validators, sentries, explorer, frontend. Browser signs once.
    *(Caveat: console-air never batches `MsgCreateDeployment` — only leases
    and closes — so this is unproven ground. Each msg carries its own
    explicitly-set dseq, so it should work at the protocol level, but gas
    limits at 6+ deployments are a real risk. Test in early M2; fall back to
    chunked txs — still one Keplr prompt per chunk — if needed.)*
13. `collect-bids` — poll all dseqs (7s interval, ~5.5-min budget per
    console-air behavior); policy engine (§6) selects a provider per deployment with
    anti-affinity across the whole set (including headscale's provider).
    Zero-passing-bids → pause with rejected-bid explanations + manual pick.
14. `create-leases` — **one batched `MsgCreateLease` tx**. Browser signs once.
    The tx also carries the **launch service fee**: a one-time bank send of
    10% of the fleet's leased monthly rate (headscale included), computed
    from the actual winning bid prices. Riding the lease tx means no extra
    signature and full visibility in the Keplr prompt. Env-configurable
    (`LAUNCH_FEE_ADDRESS`, `LAUNCH_FEE_BPS`; 0 disables — the launcher is
    open source, so the knob is honest rather than pretend-hidden); shown in
    the wizard's estimate table. Initial launch only — relaunches re-lease
    without it.

    Two day-2 service fees follow the same "ride an already-signed tx" model
    (`fee.ts`, all to the same address, all overridable): a **flat fee per
    upgrade op** (`LAUNCH_FEE_UPGRADE`, default 0.5 ACT) on the op's first
    `MsgUpdateDeployment` tx — once per op, not per component, and covering
    both rolling and halt-height upgrades; and a **top-up fee**
    (`LAUNCH_FEE_TOPUP_BPS`, default 0.5%) on each `fleet:topup` deposit.
    Relaunches are not charged — they are usually forced by a failed
    provider. The `GET /api/fee` route exposes the schedule so day-2 dialogs
    show exact amounts.
15. `send-manifests` — conductor PUTs each manifest directly to the
    provider's hostUri over mTLS (3 retries on "no lease", 5s pre-send
    delay); wait for services up; record SSH forwarded ports from lease
    status.
    **Bad-placement recovery.** Two failures cannot be retried into working,
    and looping their raw errors behind a Retry button strands the launch at
    93% (both seen live in one session):
    - *Provider unreachable* — DNS failure (a provider's zone started
      answering SERVFAIL while its deployment was healthy on-chain) or a dead
      TCP path. The provider is at fault, so it goes on the wallet's avoid
      list and neither this re-bid nor any future launch picks it again.
    - *Lease gone* — the gateway answers but 404s "no lease", after the
      client's own propagation retries. Almost always a provider-side
      **manifest timeout**: a lease whose manifest never arrived within the
      provider's window is closed, which is what happens to the rest of a
      fleet while a launch sits blocked on an unrelated failure. The provider
      is **not** blamed here — it is typically hosting the rest of the fleet
      fine, and avoiding it would needlessly shrink the bid pool.

    Either way the component is re-placed: its deployment is closed (a chain
    tx, so it works even when the gateway is unreachable, and escrow
    refunds), it is redeployed under a fresh dseq and re-bid honoring
    anti-affinity, and the `create-deployments` / `collect-bids` outputs are
    rewritten so every later step and the fleet view follow the new
    placement. Re-entrant: the dseq is pinned and each tx rides `requireTx`,
    so signature pauses resume mid-recovery — and because leasing closes an
    order's other bids, a signed lease is reused rather than re-polled (the
    same guard `deploy-headscale` and the relaunch op carry; re-polling
    reports a phantom "no acceptable replacement bid"). Only if no acceptable
    replacement bid exists does it pause for the user.

### Phase E — NODE CONFIGURATION (conductor over SSH, no signatures)

Per node, parallel where safe:

16. `upload-node-data` — sftp `node-data.tgz` → extract into
    `/root/.sparkdream` (idempotent: skip if marker file present).
17. `await-mesh` — poll `tailscale --socket=$TS_STATE_DIR/tailscaled.sock ip -4`
    until each node has a tailnet IP; build the name→IP table.
    **IPv6 black-hole workaround:** Akash providers routinely give a container
    an IPv6 stack with no working IPv6 route, and headscale sits behind
    Cloudflare, which advertises AAAA records. The tailscale control client
    tries IPv6 first, the SYN vanishes into the dead route, and `tailscale up`
    hangs until timeout — the node never joins, with no hint why (seen live: a
    fleet where the stateless explorer joined while every validator/sentry
    hung). So a node that has not joined after ~20s is remediated: resolve the
    headscale domain's IPv4 on the node and pin it in `/etc/hosts` (both musl
    and glibc consult the hosts file before DNS and use its entries
    exclusively for a matched name, so no AAAA is ever tried), then re-run
    `tailscale up --reset`. If a node still never joins, the step now fails
    with a cause — reachable over IPv4 (control-plane problem) vs unreachable
    (provider egress filtering; relaunch elsewhere) — instead of a blind
    "never joined the mesh". The durable operator-side fix is to disable IPv6
    on the headscale Cloudflare record so AAAA is never advertised.
18. `wire-tunnels` — the entrypoint creates socat tunnels **once at boot**
    from `TS_TUNNEL_n` env vars; there is no runtime re-read. Since tailnet
    IPs aren't known until now, the SDLs deploy with placeholder targets and
    this step rewires over SSH: kill the placeholder socat, launch
    replacement `socat TCP-LISTEN:<port>,fork,reuseaddr
    EXEC:"tailscale nc <validator_tailnet_ip> 26656"` processes; verify with
    `nc -zv 127.0.0.1 <port>`. These ad-hoc tunnels die on container restart
    — step 20b persists the real targets into the SDL env (the durable
    long-term fix is the entrypoint reading tunnel specs from a file;
    chain-repo image change, see §12.2). The step also substitutes the
    other sentries' tailnet IPs into each sentry's `persistent_peers`
    placeholders (the sentry full mesh from step 4) — tailnet only; PEX
    plus the advertised public `external_address` lets CometBFT find
    direct public routes between sentries on its own.
18b. `patch-validator-peers` — resolve each validator's `persistent_peers`
    placeholders, **public endpoint first**: for every assigned sentry, the
    step probes the sentry's provider-forwarded public p2p port FROM INSIDE
    the validator's container (`nc -zw 4`) and, when reachable, points the
    peer entry at `<public-host>:<forwarded-port>` — one direct TCP hop.
    An unreachable first sentry (the validator's provider filters that
    egress) is dialed OUT through a local proxy, `127.0.0.1:16657` → the
    sentry's p2p port over the mesh (userspace tailscale cannot dial a
    tailnet IP from a normal socket), so either side can re-establish the
    link: with the sentry dialing alone, a drop while the validator was
    down waited out CometBFT's uncapped redial backoff (3^n seconds,
    giving up after ~25h), which left a testnet's public RPC frozen for
    hours on 2026-10-01 while its validator signed alone. Further mesh-only
    sentries stay at their tailnet IP and reach the validator through their
    own dial-in tunnels. The step writes the whole `persistent_peers` line
    rather than patching addresses, since a stale home can carry any form
    of it (the reset's `collect-gentxs` once left a validator naming itself;
    the genesis build now restores the master's config.toml around it). Rationale, learned the expensive way on the
    first devnet join: Akash providers never allow a direct tailscale path,
    so the mesh rides the headscale DERP relay — ~400-500ms RTT with
    silent stalls that hang a p2p connection until CometBFT's slow
    ping/pong timeout. A validator on that path signed 0-45% of blocks in
    bursts and was downtime-jailed five times; on the public path it signs
    ~99.5%. The mesh remains the operational plane (SSH-less management,
    tmkms, witness proxies) — consensus traffic just stops depending on
    it. The same wiring runs in the relaunch configure step and in the
    repair op's peers pass, so relocated validators re-derive the
    best path for their new provider. The remaining relay-dependent
    fallback tunnels carry tight TCP keepalives
    (`keepidle=10,keepintvl=5,keepcnt=3`, mirroring the tmkms proxy) so a
    stalled flow dies in ~25s and redials instead of hanging.
19. *(tmkms mode only)* `await-signer` — pause with a **guided signer
    setup** panel that opens on its own at the pause, one section per
    validator. The launcher generates everything the local machine needs:
    - a downloadable per-validator bundle: ready-to-run `tmkms.toml`
      (chain id, `addr = "tcp://<validator_tailnet_ip>:26659"`, protocol
      version, state file path) + the exported consensus key in tmkms
      import format;
    - copy-paste commands: install tmkms (release binary or
      `cargo install tmkms --features=softsign`), join the mesh
      (`tailscale up --login-server=<headscale_url> --authkey=<spare
      'home' preauth key> --hostname tmkms-<network>` — the key minted in
      step 10), `tmkms softsign import`, `tmkms start`;
    - live status lines (`GET /api/launches/:id/tmkms/status`, polled by
      the panel): external machines seen on the mesh (headscale
      `nodes list` minus fleet components), and per validator "signer
      connected". The launch gate itself probes for an ESTABLISHED
      privval session through the keepalive proxy (a session on the
      backend port exists exactly while a signer holds it), never for an
      open port: sparkdreamd binds the listener at boot, so a port check
      passes with no signer anywhere and the launch sails into a chain
      that can never sign. The same panel is reachable any time from the
      launch header's "tmkms setup" button (signer moves, re-imports;
      relaunch regenerates the bundle with the new tailnet IP).

      With `topology.validators.consensusPubkeys` set (a hardware signer
      that already holds its key), the panel changes shape: no key download
      and no `softsign import`; the generated `tmkms.toml` carries a
      commented provider skeleton (yubihsm/ledger examples) with the pinned
      pubkey in a comment, and the commands walk through configuring the
      device's own provider section. The status rows gain a live key check:
      once a signer holds the privval session, the validator's own `/status`
      reports that signer's pubkey (the bundle ships no local key file, so
      the signer is the only possible source), and the panel and the
      await-signer gate compare it against the spec's pin. A confirmed
      mismatch pauses the launch with both keys named (the chain was built
      with the pinned key and would reject every vote the connected device
      produces); an unparseable answer logs a warning but never blocks the
      gate.

### Phase F — CHAIN START

20. `start-chain` — start `sparkdreamd start --home /root/.sparkdream` over
    SSH on validators (near-simultaneously — >2/3 voting power must be online
    for block 1), then sentries; honors `STARTUP_DELAY` semantics.
    *(Mechanism confirmed: `WAIT_FOR_CONFIG=true` is a one-shot env check in
    `entrypoint_ssh.sh` — the entrypoint starts sshd + tailscale then sleeps
    forever, and the script itself documents SSH-starting the binary. No
    touch-file, no signature needed for the start itself.)*
20b. `persist-start` — a node started via SSH is **not supervised**: on
    container restart the entrypoint hits the `WAIT_FOR_CONFIG=true` gate
    again and the node stays down. Once the chain is producing blocks, flip
    the env durably via SDL update (`MsgUpdateDeployment`, 1 signature +
    manifest re-PUT; same providers, no re-bid) — this also persists the
    step-18 tunnel targets. Skippable in devnet; required for testnet/mainnet.
    *(Long-term: an entrypoint touch-file gate in the chain-repo image makes
    both this step and step 18's rewiring durable without the extra
    signature — see §12.1/§12.2.)*
21. `verify-chain` — automated port of the doc's checklist: headscale
    `nodes list` shows all nodes; sentry RPC `/status` reachable and
    `latest_block_height` increasing; every validator address present in
    signatures/precommits; explorer + frontend HTTP 200 on their domains.
22. `finalize` — dashboard flips to fleet view: endpoints, providers, prices,
    escrow runway; reminder list (sweep generated mnemonics, stash age key,
    rotate preauth keys, export + stash the fleet bundle, optionally strip
    SSH from validator SDL).

Failure handling: any step error marks the launch `paused` with the error and
a resume button; steps have bounded retries with backoff where transient
(bids, tailscale join, RPC polls). A launch can also be aborted → teardown
plan (close deployments, one signature).

### Component relaunch & close (day-2)

Per-component operations on a live fleet, driven from the wallet-scoped
dashboard as mini state machines reusing the launch steps:

- **Close** — `MsgCloseDeployment` for that component's dseq (1 signature).
  The dashboard marks dependent components degraded (e.g. closing a sentry
  leaves its validator without that peer path).
- **Relaunch** — close (if still open), then re-run steps 12–20 scoped to the
  one component, reusing the stored spec and `node-data.tgz` (same node key →
  same node ID, so peers' `persistent_peers` entries stay valid): render SDL
  with a fresh preauth key → `MsgCreateDeployment` (1 sig) → bids/policy →
  `MsgCreateLease` (1 sig) → manifest → upload node data → await mesh.
  **The relaunched node gets a new tailnet IP**, so the affected subset of
  steps 18/18b re-runs on its peers: relaunching a validator re-wires its
  sentries' tunnels; relaunching a sentry re-patches its validator's
  `persistent_peers`. Persistent volumes are **lease-scoped** — closing the
  deployment destroys them — so a relaunch always starts from an empty
  volume regardless of the persistence settings: validators resync chain
  data from their sentries, and the node re-registers with headscale (new
  tailnet IP, hence the re-wiring above). Expired preauth keys are re-minted
  via headscale SSH first. Validator peer wiring is public-first here too
  (probe + fallback, per step 18b). The op ends with a **persist step** —
  step 20b for relaunches: the deploy shipped the fresh volume in wait mode
  and the start step launched `sparkdreamd` over SSH, a process any
  provider-initiated container restart silently kills, leaving the node
  dead in wait mode behind stale env tunnels (observed live: a provider
  recycling its pod every ~30 min killed a relaunched validator twice
  mid-catchup, and a recycled sentry came back with its env tunnel aimed at
  the pre-relaunch validator IP). The persist step batches one
  `MsgUpdateDeployment` (1 sig) across the relaunched component and its
  counterpart sentries: `WAIT_FOR_CONFIG=false` so the entrypoint owns the
  chain process from then on, current tunnel targets baked into the
  `TS_TUNNEL_*` env, and the counterparts' env re-aimed at the new tailnet
  IP — after which container restarts self-heal, same as a launch after
  step 20b. **tmkms fleets gate on the signer AFTER that push, never
  before**: the privval listener belongs to `sparkdreamd`, which the
  relaunch deliberately does not start until persist, so a pre-boot probe of
  that port reports "no signer" no matter how the signer is configured — a
  gate there could never be satisfied and wedged the op permanently
  (observed live). The start step only announces the new
  `addr = "tcp://<new_tailnet_ip>:26659"`; an `await-signer` step after
  persist runs the same ESTABLISHED-session probe as step 19 and pauses
  there if the signer has not been repointed. The same rule applies to the
  chain reset's signer step, which runs while the fleet is halted in wait
  mode: it announces the new chain-id once and lets the resume through,
  leaving verification to the block-production check. A relaunched node's
  *mesh clients* are repointed too, in a
  follow-up step: the explorer tunnels into a sentry's LCD and RPC over the
  tailnet, so a sentry relaunch rewrites the explorer's `TS_TUNNEL_*` env,
  batches its `MsgUpdateDeployment` (1 sig) and re-pushes the manifest.
  Symmetrically, relaunching any mesh component re-aims its own tunnel env at
  the *current* tailnet IPs of the components it dials before the deployment
  is created: an address baked at launch is only valid until that peer's own
  relaunch or a headscale re-key (observed live: an explorer relaunch
  redeployed with the sentry's pre-relaunch IP and served nothing).

**Validator relaunch: double-sign safety (mandatory, softsign mode).**
Relaunch re-uploads the *same consensus key* to a new container, and
`priv_validator_state.json` (the record of what heights the key already
signed) dies with the old lease-scoped volume — persistence does not carry
across a close+recreate. Two ways to get tombstoned + slashed
(`slashFractionDoubleSign`): a zombie old container still signing when the
new one starts (close tx confirmed ≠ provider actually stopped it), or the
new node signing a height the old one already signed. So the relaunch
machine enforces, before `sparkdreamd start` on the new container:
1. old lease closed on-chain **and** old node unreachable (SSH + tailnet
   probe both fail);
2. record the validator's last signed height (from a sentry's commit data),
   then wait a safety window of N blocks past it (default 20) before the new
   node starts signing. tmkms mode is inherently safe here (key never in the
   container); the UI says so and skips the window.
   - A sentry RPC that does not answer at close does not block the close
     (the outage that prompted the relaunch may have hit it too): the window
     is measured at the start step instead, which can only be later, and
     with no sentry answering at all the op pauses rather than guess. A
     fleet whose sentries exist but none is active (one mid-relaunch) counts
     as not answering, never as having no sentry.
   - A chain that cannot advance without this validator (a single-validator
     fleet, or one holding a third of the power) never clears the window.
     After 2 minutes without a block the step reads the sentry's
     `/consensus_state`: no prevotes or precommits **by this validator**
     held at the stuck height means nothing the old node signed can
     conflict, and the node boots; one held there parks the op with the
     reason (a sentry restart drops its vote set, after which a resume boots
     it). Its votes are picked out by the address fingerprint in each vote
     string (`Vote{index:<first 6 address bytes> ...}`), since the other
     validators keep voting on a height stalled without it; an answer with
     no vote strings falls back to counting every vote, which only pauses.

**Relaunching sentry-0** tolerates an unreachable validator or fellow sentry
the way a validator relaunch tolerates its sentries: those writes land on
other machines and are re-aimed by their own relaunch or by repair. When the
spec has `publicEndpoints`, a final `public-dns` step waits for the API and
RPC domains to answer from the new provider and otherwise pauses with the
`CNAME` records to set (node resize runs the same step after its cutover).
The confirm dialog names those domains up front.

**Pre-action guards** (computed from topology + chain state, shown in the
confirm dialog):
- *Last-peer-path warning*: closing/relaunching a sentry whose validator has
  no other sentry isolates that validator — it misses blocks and risks
  downtime-jailing if the operation outlasts `signedBlocksWindow`. The
  dialog states this and suggests sequencing (add/relaunch a second sentry
  first on mainnet).
- *Balance check*: relaunch needs a fresh escrow deposit before the closed
  lease's refund settles; verify wallet balance covers it before closing
  anything.
- Stateless components (explorer, frontend) skip all of the above — close
  and relaunch freely.

Both actions record into `launch_steps` like any other step, so they're
resumable and their provider decisions are explainable in the UI.

### Chain-data backups and restores (day-2)

`data-backup.ts`. Chain data goes to the mesh backup's bucket under
`sparkdream-launcher/<chain-id>/chain-data/` (so the mesh backup is a
prerequisite), as `data-<UTC time>-h<height>.tar.zst.age` plus a
`latest.json`; a rolling pair is kept (the last 2, which with a daily
schedule means today's and yesterday's, about 190 MB a day of growth each
on devnet in 2026-10). The node image must carry `s5cmd`,
`age`, `zstd` and the entrypoint's launcher hold (chain repo, 2026-10).

- **Backup** (`data-backup` op, "chain backups…" → Back up now, or a daily /
  weekly schedule that only runs when a sentry other than sentry-0
  exists, and that also runs at once after a node upgrade, halt-upgrade or
  reset, which leave no usable backup until the next one; never while the
  chain nodes run different images, when the fleet is partway through an
  upgrade and a node on the old image answers its RPC without following the
  chain): the source is the sentry chosen under "copy from" in the dialog
  (`data-backup-source:<launch>`; a schedule never takes a chosen sentry-0),
  else the highest-numbered sentry other than sentry-0,
  else sentry-0 after a confirm (its public endpoints and the validator's
  link stop for the copy), never a validator. `hold` writes a deadline to
  `<home>/.launcher-hold` and restarts the container (`kill -TERM 1`, PID 1
  being the node; a wait-mode container, whose PID 1 is a tail, is refused,
  since restarting it would start nothing); the entrypoint then keeps the node
  stopped until the file is removed or its deadline (30 min, refreshed
  every 15 s during the copy) passes. `upload` streams
  `tar | zstd | age -r <fleet recipient> | s5cmd pipe` (2 parts in memory,
  nothing on disk; a part is 32 MB until the data directory passes 256 GB,
  then grows with it, because S3 takes at most 10,000 parts an object and
  an upload past that fails at its very end), detached and polled; credentials reach the node
  only in an uploaded env file the script deletes on start, and a `tee`
  hashes exactly what was uploaded. `release` removes the hold and waits for
  the node. A failed upload removes the hold before it pauses, and a resumed
  one holds the node again before copying.
- **Verify** (after `release`, the node serving again): the node reads the
  object back and unpacks it to nowhere (`s5cmd cat | age -d | zstd -d |
  tar -t`, every age chunk authenticated), with the age identity sent for the
  check and deleted after. Only a backup that passes is recorded
  (`verified: true` plus the upload's sha256) and becomes `latest.json`, and
  only then are older ones pruned. One that fails is deleted from the bucket
  and taken again once (`RerunFrom` hold/upload/release); a second failure
  pauses the op with what the hashes say: the bucket returning different
  bytes than the node uploaded (upload or storage at fault) or exactly the
  same ones (the node produced a broken stream). Seen 2026-10-05: the first
  live restore (add-sentry) found both devnet backups failing age
  authentication mid-file, and the node silently replayed from block 1.
  The objects were intact: `s5cmd cat` (v2.2.2) against 4everland ends a
  download at a random point without an error (two reads of one intact
  1.4 GB object stopped at 419 MB and 206 MB; `aws s3 cp` read it whole).
  Verify and restore therefore read through `s3get` (`S3GET_FN`), curl with
  `--aws-sigv4` fetching 64 MiB ranges, each length-checked and retried up to
  6 times, the key passed on a pipe (`-K -`) rather than the command line, and
  a missing or empty object refused (4everland can answer a missing key's
  HEAD with length 0). Uploads still use `s5cmd pipe`, which round-trips
  intact.
- **Kept copies**: a record with `kept` (why it is kept) is outside the
  rolling pair. Its object is named `kept-<UTC time>-h<height>.tar.zst.age`,
  so the prune on the node, which lists `data-*`, never sees it, and its
  check neither writes `latest.json` nor prunes (`KEPT` in the check's env).
  It is listed with a "kept" tag and its reason, is never what a node starts
  from (`restoreBlocker`), does not count as the fleet's latest backup, and
  stays until someone deletes it in the dialog. The one writer is the halt
  upgrade's pre-upgrade copy (see "Node upgrades").
- **Download** (a backup's download in the dialog, `GET
  /api/fleet/:id/data-backups/:name/download`): for a copy kept outside the
  bucket, which matters most for a kept copy since nothing ever retakes it.
  The conductor signs a link to the object (an S3 presigned GET, valid 24
  hours, path style) for `curl -C -` to fetch from the bucket directly.
  "Save with the browser" goes through the conductor instead (`GET
  /api/download/:ticket`, see Mastodon's download), since a browser cannot
  pick up a response the bucket ends early. The file
  is the encrypted upload, so the dialog also shows the recorded sha256 to
  check it against and the command that unpacks it with the fleet's age key
  (`secrets/age.txt`, also in a full launcher backup).
- **Delete** (a backup's delete in the dialog, `DELETE
  /api/fleet/:id/data-backups/:name`): removes the object through a running
  sentry (`s5cmd rm`; the conductor has no S3 client) and drops the record.
- **Detached scripts** (backup and restore): started under `setsid` with
  their pid and status in `/tmp`, so a script that died with its container
  reads as dead rather than "still running". The poll gives up on a failed
  or dead script, after 12 hours, after 20 failed polls in a row, and (for
  a restore) after 20 minutes without the copy growing; giving up kills the
  script's whole session before anything else happens.
- **Records**: the launcher keeps the bucket's list in the settings table
  (`data-backups:<launch>`) with height, time, source and the sha256 of the
  genesis it was taken on.
- **Automatic restore** (on by default, per-fleet switch in the dialog): the
  end of `prepareNodeHome` (relaunch, add-sentry, resize staging) restores
  the latest backup into the fresh volume before the first boot, keeping
  the node's own `priv_validator_state.json` and dropping the source's
  `cs.wal`. It does not fail the step: no backup, no tools or a broken
  bucket means a sync from peers as before. The one exception is a restore
  that had to be given up but could not be stopped (the node stopped
  answering): the step fails rather than start the node on a data directory
  that may still be being replaced.
- **The swap** (restore script): the new data is moved in only once the
  copy is complete and no `sparkdreamd` is running (a held node's hold is
  renewed just before), the old directory goes to `data.old` first and
  comes back if the move fails or a killed run left it there.
- **Suggested before a long replay** (`backupStanding`, `scratchSyncWarnings`):
  with no usable backup (none, automatic restore off, or one blocked), a
  node relaunch, resize or add says so in its confirm with an estimate (the
  chain height over the fleet's last measured replay rate, which a resize's
  sync records, else 5 blocks/s), and the relaunch and resize confirms first
  offer to open chain backups… (`backupFirst`; the op is asked for again
  after). The fleet card shows the same estimate with a chain backups…
  button, and the monitor alerts at most once a day when a fleet with a
  backup bucket has no usable backup or only one older than 7 days. Seen
  2026-10-04: a devnet sentry resize replayed ~175k blocks for 8 hours that
  a backup would have reduced to minutes; neither fleet had ever taken one
  (a schedule needs a sentry other than sentry-0, and both had one).
- **Never restored** (`restoreBlocker`): a backup that was never verified
  (every backup before 2026-10-05; shown as "unverified"), one taken on another genesis
  (a reset keeps the chain id, so only the genesis hash tells the chains
  apart), or before a completed node upgrade, halt-upgrade or reset (the
  running binary cannot replay the blocks up to the upgrade height; an
  upgrade of service components only, such as the bridge, does not count).
  A new node starts from the newest backup none of these block
  (`latestRestorable`).
- **In-place restore** ("restore from backup…" on a node, `data-restore`
  op): hold, restore a chosen usable backup over the data directory (the
  hold renewed while it runs, and taken again on resume if it ran out),
  release. For corrupted data or a node wedged on bad state, without
  moving it.

### Unattended recovery (day-2)

Three opt-in pieces turn an incident into a fix nobody has to start:

- **Auto-recovery policy** per fleet (fleet card "auto-recovery", off by
  default; component groups validators / sentries / headscale / services).
  When an incident confirms and its suggested fix is relaunch, force
  redeploy or restart, `FleetService.autoRecover` starts that fix as an op
  with `auto: true` (a restart runs directly). Guards: no other op active
  (an incident that opens during one is tried again once it is done); at
  most 2 automatic attempts per component per 24 h, restarts included
  (they are no op, so `auto-restarts:<launch>:<key>` records them), then
  an alert hands it over; a softsign validator is moved only when the incident is
  `lease-not-active` (tmkms keeps its own watermark, so it needs no proof);
  headscale only with a verified mesh backup. Alerts go out when it starts, when
  it needs a signature it may not make, and when it gives up.
  An incident that starts with a restart or a force redeploy and stays
  down climbs `RECOVERY_LADDER`, one rung per pass once the last try had
  its grace period (5 min after a restart, 10 min after an op, and no op
  running): restart, force redeploy, a new deployment on the same provider
  (a relaunch with `stayOn`: that provider's bid is leased ahead of the
  policy's pick, and the policy places the component only when it does not
  bid), and last a move to another provider. The move comes last because
  placement is the operator's choice. The two relaunch rungs run only when
  the provider no longer reports the container running, never after an op
  started by hand on the component, and for a mesh member only while
  headscale is not down (it mints the join key). The rungs of one
  incident do not count against the daily limit; the ladder bounds them.
  The chain's only validator is not relaunched from a backup more than
  `STALE_BACKUP_BLOCKS` behind the head: a node that is the sole validator
  does not fast-sync, it takes missing blocks about one a minute. A
  `data-backup` op (`before: <key>`) copies a sentry first, once per
  outage (the chain is stopped, so the sentry holds the head), and the
  relaunch follows on a later pass. A relaunch by hand warns of the same
  and offers the backup.
- **Unattended signing** (System panel, per wallet; see the signing model):
  after a drive parks on a signature, `signUnattended` signs it when the
  rules allow, and the monitor retries parked auto ops each pass (so a
  grant made later picks them up). Anything else (a fee-bearing op, a
  missing grant, the cap reached) waits for Keplr as before.
- **DNS** (System panel, "Recovery and alerts" in the settings menu;
  launcher-wide Cloudflare API token with DNS Edit, Zone Read and Origin
  ("Origin Rules") Edit on the fleets' zones, all zone-level permissions,
  `dns.ts`; saving checks it the way updates use it, by listing the zones it
  sees and reading one zone's records and its origin rules, since
  `/user/tokens/verify` rejects account-owned tokens). Every step that
  pauses for DNS tries the token first, then re-checks for 3 minutes before
  pausing with the records to set (`dns-steps.ts`): launch-time
  `deploy-headscale` and `verify-chain`, the relaunch and add-component
  `verify` of service components, sentry-0's `public-dns` (relaunch and
  resize), headscale's `dns` and the domain change's `verify`. Records: the
  zone is found by suffix; an existing CNAME is updated in place, keeping
  its proxy setting; A/AAAA records are replaced, and put back if the new
  CNAME cannot be written; a name holding any other record type (MX, TXT,
  CAA...) is left to the operator; a new name is proxied, like every fleet
  domain (SSL Flexible: Cloudflare ends TLS, the ingress speaks HTTP).
  The sentry's public API and RPC are forwarded ports (1317 and 26657
  exposed globally), not the port-80 ingress: `pointOrigin` sets a CNAME to
  the provider's host and an Origin Rule on that hostname rewriting the
  destination port to the lease's forwarded port. An existing rule matching
  exactly that one host (`http.host eq "h"`, `==`, or a one-element `in`
  set; the operator's own included) gets the new port in place, otherwise
  the launcher adds a rule of its own (creating the zone's origin ruleset if
  needed); a wider rule that mentions the host is the operator's, and the
  step pauses with the port to set.

A relaunch can still pause for what only a person can do: a tmkms signer the
launcher does not manage (repoint it), or DNS outside the token's zones.

### Adding a sentry to a running fleet (day-2)

"add…" → sentry on a chain fleet (the fleet card's one add action, which also
offers the service kinds; `add-sentry` op, `add-sentry.ts`) bumps
`topology.sentries.count` (an explicit `mapping` gains an entry fronting
validator `S mod V`), optionally records `infra.nodeSizes`, and runs:

1. `home`: `sparkdreamd init` for the new sentry, its node id merged into
   the `generate-keys` output (every peer-line writer reads ids there),
   genesis copied from val-0's home, `renderNodeConfigs` for it. The other
   nodes' launcher-side `config.toml` gain it the way render-configs would
   have written it (fellow sentries: `id@{{TAILNET_IP:sentry-S}}:26656` in
   `persistent_peers`; everyone: `unconditional_peer_ids`), and every
   touched bundle is re-packed, so a later relaunch of any node boots
   knowing it.
2. `render`: its SDL (no public accept hosts: those stay on sentry-0) and
   its fleet row. Rows outside the launch plan are never rebuilt from step
   outputs, so the row sticks.
3. The relaunch steps minus `close` (deploy, lease, manifest, configure,
   start, persist). Without a close output `configure` treats the node as
   added: `wireMovedNode` appends it to the live peers instead of
   rewriting an old address, and the validator's peer line is rebuilt
   from the topology, which now lists it.

A closed sentry is removed with the fleet card's **remove** (the same
button closed service components have), for the highest-numbered sentry
only and never sentry-0 (`removeSentry`): the spec counts one fewer, its
size, row, node id, home, bundle and SDL go, the other homes' peer lists
lose it (bundles re-packed), and the running nodes' persistent_peers and
unconditional_peer_ids are edited over SSH (busybox awk), which they act on
at their next restart. Nothing is signed: its deployment is already closed.

Abandoning the op before the sentry is active undoes the request
(`undoAddSentry`): the spec's `topology.sentries` and size go back, its row,
node id and launcher-side files are dropped, and the other homes' peer lists
lose it (bundles re-packed). Once `configure` has run, the live peers may
list it, and the abort says to run repair.

The new sentry block-syncs from block 1 off its peers and shows
catching-up until it reaches the head. With two sentries a validator no
longer loses the chain when one sentry's provider dies, and the relaunch
confirm stops warning that sentry-0 is its only connection.

### Service component kinds and adding one to a running fleet (day-2)

Everything a fleet runs beside its chain nodes is a *service component*, and
each kind is declared once, in two halves:

- **`COMPONENT_KINDS`** (`packages/launch-spec/src/components.ts`) holds the
  facts the spec layer, the conductor and the UI all read: label, whether the
  kind joins the mesh, runs sshd, serves a public domain, needs a sentry or the
  sentries' LCD, and where uploads land. `serviceComponents(spec)` derives the
  enabled ones from it; validate-spec, `lcdRequired`, the cost table and the
  fleet card read it instead of comparing keys.
- **The conductor descriptor** (`apps/conductor/src/components/<kind>.ts`)
  holds the rest: the SDL services it renders (a kind may run several in one
  deployment; they share a provider and reach each other by service name),
  which of those carry the kind's own image (an upgrade swaps only those, so
  a sidecar keeps its image), the lease-shell service, the mesh tunnels its
  env bakes (re-aimed when a peer moves), how an upgrade or chain reset
  refreshes its chain identity (`patch` in place so resolved tunnel IPs and
  auth keys survive, `rerender` wholesale, or `none`), and any env derived
  from domains for a retarget.

Adding a kind is an entry in each half plus a schema toggle; there is no
sweep for `key === "explorer"`. Health, relaunch and upgrade gate on HTTP 200
only for a kind with a domain; a domainless kind is healthy when its lease is.

**Add component** (`POST /api/fleet/:id/components`, op `add-component`)
places a kind on a fleet that launched without it, or brings back a closed
one: enable it in the stored spec and re-validate (a refusal changes
nothing) → render its SDL and create the row → open what it needs on the
sentries → the relaunch placement steps minus the close (fresh deployment,
bids, lease, manifest, health gate: 2 signatures). The wallet's avoided
providers are kept off as for a relaunch (add-sentry too); until 2026-10-04
they were not, and an ntfy landed on a provider the wallet had avoided for
its broken ingress. Every placement's lease step reads the wallet's avoid
list as it stands when it runs (not only as it stood at the request), except
the component's own current provider, which a resize may keep.

**Broken provider ingress.** A provider can accept the lease and run the
container while its ingress routes nothing: the domain answers 404 whatever
DNS says. Every gate that probes a domain (launch-time `verify-chain` /
`verify-services` for service components, the relaunch and add-component
`verify`) now checks past DNS before pausing (`ingressVerdict`): when the
lease reports the container ready and the provider's own generated hostname
for it (plain HTTP on the ingress, no DNS or Cloudflare involved) does not
serve the health path either, the provider is at fault. The placement then
moves by itself: the provider goes on the wallet's avoid list, the
deployment is closed (a signature, or the unattended grant for an
auto-recovery op), and the placement steps run again from fresh bids
through the engine's `RerunFrom` (a step names earlier steps to forget and
the drive starts the plan over, done steps skipping), at most twice before
it pauses with what it found. At launch this is the fleet card's re-place
(send-manifests and everything after it, `replaceRerunSteps`). A container
not yet ready, or no generated hostname, is never blamed on the provider.
The monitor's provider probe reads the same: a public component whose
provider does not serve its own hostname is `ingress-broken`, an incident
whose fix is a relaunch, not a restart.

The same move covers the other public placements (`replacePlacement` in
fleet-ops, one helper for every op):
- **sentry-0's API and RPC** are forwarded ports, so `forwardedVerdict`
  tries `host:externalPort` directly and blames the provider only when the
  node answers on its own localhost over SSH; sentry-0's relaunch then
  re-runs from deploy to `public-dns`. A resize's `public-dns` only reports:
  past its handover, the deployment is the node.
- **headscale**: the relaunch's `dns` step (deploy to `dns` again) and the
  launch's `deploy-headscale` gate (its own `replace-close` tx, since that
  step drops any pending `deploy-headscale:close:<dseq>` on every pass while
  the lease lives, which would discard the signature the close waits for).
Every lease step reads the avoid list live (the op's params, then the
wallet's), so a provider left mid-op is never picked again by the rerun. Abandoning it closes its
row so it can be added again.

The new deployment runs the current release. The images it runs, its own and
its side services' (`sideImages`, e.g. Mastodon's sdap), are raised to the
network profile's default when the stored spec names an older tag of the
same repository. The stored spec otherwise keeps the images the fleet
launched with: without this, a Mastodon added to a fleet launched before
wallet sign-in would be refused its images. An image shared with a component
already running (sdap, which a verifier also runs) is recorded as the new tag
there too; that deployment picks it up at its next relaunch or upgrade.

Opening the sentries is `applySentryServe` (`apps/conductor/src/sentry-serve.ts`),
a section-scoped, idempotent app.toml transform. It runs in three places so a
sentry never serves less than the current spec needs: at render time, over
SSH on each live sentry when a component is added (restarting only the ones
it changed), and after a relaunched sentry unpacks its launch-time bundle,
which predates any component added since.

### IBC relayer (component `relayer`)

One Hermes process per fleet relays every path in
`topology.components.relayer.paths`. A path is `transfer` (ICS-20, port
`transfer`, version `ics20-1`) or `federation` (x/federation packets, port
`federation`, version `federation-1`). The two differ only in port, version
and what has to happen on-chain afterwards, so they share one component. Its
counterparty is either another fleet on this launcher (`{ fleet }`) or any
chain given by its endpoints.

- **Image and contract.** The chain repo's `Dockerfile-hermes`, tagged with
  the chain version. The launcher uploads a Hermes config, a path manifest and
  the key mnemonics over SSH. The image's `relayer-bringup` imports the keys
  and opens clients, connection and channel per path, reusing whatever is
  already open. Its `relayer-run` starts Hermes once a ready marker exists, and
  restarts it across container restarts.
- **Reaching the chains.** A Spark Dream chain is reached through mesh tunnels
  to its sentry-0: gRPC on local 9090+i and RPC/websocket on 26657+i, where 0
  is this fleet and 1..n are the fleet counterparties in path order. Sentries
  bind gRPC to localhost, so `applySentryServe` opens `[grpc]` on
  `0.0.0.0:9090`:
  - on this fleet's sentries, at render time;
  - on a counterparty fleet's sentry, over SSH with that fleet's key, when
    linking;
  - on any sentry another fleet's relayer dials, at relaunch (`relayedBy`).
- **Mesh or public route.** A fleet counterparty's `via` says how the
  relayer reaches its sentry-0. `resolveRelayCounterparty` settles it at
  launch creation, add-component and a paths change, together with the
  other checks (this wallet's fleet or one that shares with it through
  `sharing.wallets`, same Akash network, finished launching) and rewrites the
  reference to the launch id:
  - **mesh** (the default when both fleets share one tailnet: `reuseFleet` in
    either direction, or both borrowing a third fleet's): the tunnels above.
  - **public** (the only way to a sister chain on another mesh): the
    sentry-0's provider-forwarded ports. RPC is forwarded already; gRPC needs
    a 9090 expose, and a lease forwards only the ports its deployment was
    created with: a deployment update adding one is refused by the provider
    ("over-utilized PORT endpoints", 2026-10-02), after its tx has already
    moved the on-chain version. So the link (`openPublicGrpc`) binds gRPC
    beyond localhost in app.toml, writes the expose into the stored SDL, and,
    when the running lease forwards no gRPC, pauses asking for a relaunch of
    that sentry-0 (by that fleet's own wallet when it is another's), which
    deploys the stored SDL. Once forwarded, the gRPC and RPC endpoints are read
    from lease status and stored in the `relay-public:<launch>` setting, keyed
    by the sentry's dseq. A sentry relaunch also re-aims its validator's
    running dial-out tunnel; the validator's deployment env keeps the old
    address until a repair.
  Endpoint counterparties are dialed directly, so their gRPC must be public.
- **Keys and gas.** One mnemonic (`relayer` in `mnemonics.json`) gives an
  address on every chain, each with its own prefix and HD path. The own-chain
  address is funded in genesis (`genesisBalance`, 25 SPARK by default). Any
  other chain's key is funded by the operator: the link step pauses
  (AwaitUser) and names each unfunded chain's address and gas denom, then
  resumes.
- **Funds at risk, and the cap.** Hermes signs with a raw key and cannot use
  an x/session key, so the relayer's key is on its provider and whatever it
  holds on any chain is at that provider's mercy. The launcher keeps it to gas
  money:
  - `relayer.maxBalance` (100 SPARK by default) caps every Spark Dream chain;
    an endpoint counterparty sets its own `maxBalance`.
  - validate-spec refuses a `genesisBalance` above the cap and always warns
    that the key is hot.
  - The funding pause asks for about 1000 relay transactions of gas (300k
    gas each at the chain's gas price), never more than the cap.
  - Each link records every key's balance against its cap in `state.json`,
    and logs a warning for a balance above it. The fleet panel's "channels"
    view flags it as OVER CAP.
  - Between sister Spark Dream chains the chain refunds relay fees (chain
    repo `app/relayrefund`, from the release after v1.0.43). A successful,
    non-redundant relay on an ACTIVE federation peer's federation or transfer
    channel gets its fee back, so the key's balance there works as a float
    and stays level. External chains and standalone client refreshes still
    cost gas, so the cap matters most for those.
- **Link** (launch step `link-relayer`, the relayer's `configureSteps` after
  every placement, and op `relink`). The steps:
  1. Open the counterparty sentries' gRPC.
  2. Upload the config and manifest.
  3. Import the keys.
  4. Run the fund check.
  5. Run bringup.
  6. Pin each chain's packet filter to exactly the opened channels, so a
     stranger's channel on the same connection is not relayed on this fleet's
     gas.
  7. Start or restart Hermes.

  Each run records the addresses and channels in `<launch>/relayer/state.json`
  (`GET /api/fleet/:id/relayer`). Linking is idempotent: a relaunched relayer
  or a relink reopens nothing that is still open. After a chain reset on
  either end, run `relink`.
- **Counterparty moves.** When a fleet relaunches its sentry-0, relaunch's
  mesh-client pass also re-aims every other fleet's relayer that tunnels to it:
  env rewrite, update tx and manifest push, as for this fleet's own mesh
  components. A relayer on the public route notices on the monitor's tick
  instead: the stored endpoint's dseq no longer matches that sentry-0, so it
  queues a relink, which reads the new forwarded ports (the relaunched
  sentry keeps its 9090 expose, since relaunch reuses the stored SDL).
- **Settings editor** (the relayer card's "settings…"). Edits the paths and
  the Spark Dream key cap without spec YAML: the current connections with
  their channels, peers and funding state; "Add connection" (content
  federation with a Spark Dream sister chain, ticking a companion transfer
  path by default, or token transfers) from the sister fleets this wallet may
  relay to (`GET /api/fleet/:id/relayer/settings`, with each one's route),
  well-known chains (`CHAIN_PRESETS`: Osmosis testnet and mainnet, Cosmos Hub,
  Noble, mainnets defaulting to `openWhenFunded`), or any chain by URL
  (`POST /api/relayer/detect` reads the chain id from RPC `/status` and, from
  the LCD, the address prefix, minimum gas price, x/federation and
  x/identity, so federation is only offered to a Spark Dream chain). Review
  lists in plain words what applying does (channels, federation peers and who
  signs each end, a public route's signature, funding) before the paths op
  starts. A cap change alone is saved without an op.
- **Health.** The relayer has no domain, so the monitor probes the container
  over SSH (descriptor `probe`): hermes running, not linked yet, or linked
  with hermes down. A chain reset queues a `relink` op behind itself, since
  it wipes every IBC object and re-keys the relayer's genesis account.

### Federation peers (step `link-peers`)

A federation channel carries nothing until each chain has registered the
other as a peer, set a policy, and activated it. `link-peers` runs after
`link-relayer` (in the launch, after every relayer placement, and in
`relink`) and brings each federation path's peer to ACTIVE on both ends with
`ensurePeerActive` (`apps/conductor/src/peering.ts`):

1. `MsgRegisterPeer`: `ibc_channel_id` is that chain's end of the federation
   channel, `ibc_transfer_channel_id` its end of a transfer path to the same
   chain (voucher metadata is keyed on it), and `peer_identity` is the other
   chain's `x/identity` record.
2. `MsgUpdatePeerPolicy`, only when no policy was ever set, because it is
   stored whole and a rewrite would clobber an operator's edits.
   `deploy/relayer/setup_peers.sh`'s content types, 100/epoch, and
   reputation on.
3. `MsgResumePeer` needs the Commons Operations Committee *policy*: a
   proposal (fee from `commons.params.proposal_fee`), the founder's yes vote
   (early acceptance on a one-founder committee), and execution retried until
   `min_execution_period` has passed. The proposal id is pinned to a file, so
   a pause resumes the same proposal.

Every stage is skipped when the chain already shows it done, so re-runs cost
a few queries. A SUSPENDED peer is never resumed, since suspension is a
deliberate committee act. A peer bound to another channel is logged and left
alone, because rebinding is remove + re-register.

**Who signs.** The launcher signs with a chain's founder key when it
generated it (`accounts.initial` with `generate` and `council.founder`),
through `sparkdreamd tx sign`/`broadcast` from that launch's master keyring.
That covers the other fleet on a fleet-to-fleet path too. With no such key
(an external founder, or a counterparty chain given by endpoints),
`ensurePeerByWallet` reads where the peer stands and pauses **once per
chain** with everything left (a `PeerSetup`), finishable three ways:

1. **Keplr here**, when this browser's wallet holds a committee member of
   that chain: the pause's WalletRequest is the next transaction (register
   and policy go out as one, since a member signs both directly; then the
   activation proposal, the vote, the execute), and signing resumes the op.
2. **Another computer**: one self-contained bash script (messages inline,
   only `KEY` to edit) that sends every remaining transaction, looks the
   proposal id up on the chain, and retries execution until the committee's
   minimum execution period has passed.
3. **That chain's frontend** (a launcher fleet's sparkdream-ui): prefilled
   links into its federation page, `?register=1&peer_id=…&channel=…
   &transfer_channel=…&peer_api=…&identity=<base64url>` for the register
   form (sparkdream-ui v1.0.77 and later fill in the transfer channel and
   fetch the peer's chain identity), then `?policy=<peer>` and
   `?activate=<peer>`.

Whichever route is used, the monitor resumes the op by itself: it reads the
peer through the chain's REST API every tick (`peerProgress`: registered,
policy set, status) and drives the launch once that differs from what the
pause recorded, or once an accepted activation's execution time has passed.

### Mastodon (component `mastodon`)

One deployment, so everything shares a provider and reaches each other by
service name:

- **`mastodon`:** web and sidekiq in one container, because an Akash
  persistent volume belongs to one service and both write media.
- **`streaming`:** the upstream streaming image, on its own ingress,
  `streaming.<domain>` by default.
- **`db` (postgres) and `redis`:** exposed only to the two Mastodon services.

The domain is permanent, since ActivityPub ids embed it, so it is not
retargetable.

- **Image.** The chain repo's `Dockerfile-mastodon` is upstream v4.7.2 plus:
  - `mastodon-run`, which takes over the root-owned media volume, waits for
    postgres and redis, runs `rails db:prepare` (so an upgrade migrates
    itself), then supervises puma and sidekiq as uid 991;
  - an initializer that turns on `assume_ssl` under `SPARKDREAM_ASSUME_SSL`.
    TLS ends at Cloudflare or the ingress, which forwards plain HTTP with
    `X-Forwarded-Proto: http`, so stock `force_ssl` would redirect forever;
  - an initializer and stylesheet that make dark the default color scheme
    (upstream follows the visitor's system) on a black background. A user's
    own Appearance preference still wins; `SPARKDREAM_DARK_THEME=false`
    restores upstream's look;
  - `mastodon-bootstrap`, idempotent setup driven over lease-shell (the image
    runs no sshd).

  `test/federation/mastodon/image_smoke_test.sh` checks all of this behind
  an http-only proxy.
- **Secrets.** `SECRET_KEY_BASE`, OTP, VAPID (P-256, urlsafe base64),
  Active Record encryption keys and the postgres password are generated in
  the conductor into `secrets/mastodon.json` and rendered into the SDL env.
  They are never regenerated: losing them locks every account out.
- **Configure** (`configure-mastodon`, launch step or `configureSteps`):
  1. Create the Owner (the launcher bypasses Mastodon's email MX check for
     its own accounts only).
  2. Keep the generated password, shown once in the accounts panel as
     `mastodon-owner`.
  3. Set the registrations mode. The default is `none`: the instance exists
     to host the bridge account, and authors follow that account from their
     own servers, so nothing needs local sign-ups. `approved` and `open`
     remain for an instance meant as a community home.
  4. Set how long other servers' media is kept (`mediaCacheDays`, default
     7): Mastodon's media cache retention period. Mastodon copies every
     image and video on the posts it receives and deletes none of them
     unless this is set; an instance with 8 accounts filled its 10 GiB
     media volume in four weeks. Its daily cleanup then deletes older
     copies (fetched again on demand); local posts and uploads are never
     deleted. `0` keeps everything.
  5. With wallet sign-in, sync the chains whose members may sign in (below).

  Health checks and DNS gates cover both ingresses (descriptor `ingress`).

**Size.** `mastodon.size` picks the resources: `small`, the default, is
about 2.1 CPU, 3.6 GB RAM and a 10 GiB media volume, with one puma worker
(`WEB_CONCURRENCY=1`, `MAX_THREADS=5`, `MALLOC_ARENA_MAX=2`) so web and sidekiq
fit in 2 GiB. `standard` is about 4.25 CPU, 8.3 GB and 20 GiB of media. Akash
cannot change a lease's resources, so moving between sizes means closing the
component and adding it back: a fresh instance whose database starts empty.

**Mail.** Without `mastodon.smtp` mail is written to disk and never sent, so
people who sign up cannot confirm their address (validate-spec warns unless
registrations is `none`, where nobody signs up). There is deliberately no
self-hosted mail component: an Akash lease sends from a shared provider IP
with no reverse DNS the tenant controls, often with outbound port 25 blocked,
so direct delivery would land in spam or bounce depending on the provider.
With it,
Mastodon sends through the relay: `server`, `port`, `login`, `fromAddress`,
`security` (`starttls` on 587, `tls` on 465, or `none`) and `authMethod`. The
password is accepted with the spec when the component is added or the launch
is created, then moved into `secrets/mastodon.json` (`smtpPassword`) before
the spec is stored, since specs are exported and shared.

**Wallet sign-in** (`mastodon.walletLogin`: `enabled`, `domain`, and
`minTrustLevel` defaulting to `new`). The domain defaults to the instance's
own at the same depth (`mstdn.example.io` → `mstdn-login.example.io`,
`defaultLoginDomain`). Cloudflare's free edge certificate covers the zone and
one level below it, so `login.mstdn.example.io` would get a certificate
error; validation warns about a sign-in domain deeper than the instance's. Members of a Spark
Dream chain get an account on the instance by signing in with Keplr. There is
no email to confirm and no password to reset, so the instance needs neither a
relay nor sign-ups, and `registrations: none` stays right.

- **Services.** `sdaplogin` (in the sdap image) rides along as a `login`
  service on its own ingress. It is an OpenID Connect provider for exactly
  one client, this Mastodon, whose stock OIDC env points at it
  (`walletLoginEnv`). The client secret and the provider's RSA signing key
  are generated into `secrets/mastodon.json` (`loginClientSecret`,
  `loginSigningKey`) the first time an instance renders with sign-in on,
  existing instances included.
- **Sign-in.**
  1. The member picks a chain on the login page and signs a challenge with
     `signArbitrary` (ADR-036).
  2. The provider checks the signature, then reads x/rep membership (active,
     at or above the trust floor) and the member's primary x/name from that
     chain's public api.
  3. The account's uid is the address bytes in hex, the same on every chain
     the key is used on. The handle is the x/name with `-` turned into `_`,
     set by the image's `zz_sparkdream_wallet_login.rb`.
  4. With no x/name, no account is created, and the page says to register
     one. Mastodon approves accounts created through a provider even with
     registrations closed, so the provider is the only way in.
- **Chains.** The instance offers its own chain (a chain fleet's) plus every
  chain whose standalone bridge links it. `configure-mastodon` and a
  standalone bridge's `link-bridge` write the list into the instance
  (`mastodon-bootstrap login-chain sync`, stored in Postgres, so backups and
  migrations keep it). `sdaplogin` reads it back from the instance's
  `/sparkdream/login-chains.json`. When a standalone bridge closes, or its
  fleet shuts down, settling that close queues a `reconfigure` of the linked
  Mastodon, which re-syncs without that chain. A chain can be offered only
  when it has public `api` and `rpc` domains; each entry is `walletChain(spec)`
  plus the trust floor.
- **Losing membership.** An hourly sidekiq job in the instance asks
  `https://<login domain>/membership/<uid>`. It disables the login of an
  account whose owner is no longer an active member of any offered chain,
  which also ends open sessions, and re-enables it once they are again. It
  never re-enables an account an admin disabled, and it changes nothing when
  a chain cannot be reached.
- **Signing in from another key.** A member can give another address an
  x/session SIGN_IN grant naming the instance's host (sparkdream-ui
  Permissions, "Sign-in grant"; chain upgrade `sign-in-grants`). When that
  address connects on the login page, it is offered the member's account
  and signs a challenge that names it; `sdaplogin` checks the grant and the
  member's standing and signs it in as the member, with `sparkdream_delegate`
  / `_grant` / `_chain` claims. The image records the session against the
  grant, and a 10-minute sidekiq job asks
  `https://<login domain>/sign-in-grant/<chain>/<id>` and ends the session
  once the grant is revoked, declined or expired. Tokens of apps authorized
  from such a session stay until revoked in the account's settings. Needs an
  sdap and a Mastodon image from the release carrying the chain upgrade; the
  launcher renders nothing new for it.
- **Turning it on later.** For a running instance, use the "settings…"
  action (below). It moves the instance, as a resize does.
- **Images.** Both halves must be new enough: an sdap image that ships
  `sdaplogin`, and a Mastodon image with the initializer and the
  `login-chain` bootstrap action. Older images would deploy and then fail (the
  login service crash-loops, the chain sync never lands). So validation
  refuses sign-in when `images.sdap` or `images.mastodon` carries a version
  tag older than `WALLET_LOGIN_MIN_VERSION` (`v1.0.46`, the first release
  shipping both), and "settings…" refuses the move with the same message.
  Tags that are not versions (`dev`, `latest`) cannot be judged and pass.
  For a running fleet, upgrade both images first, then turn sign-in on.
- **Tests.** `test/federation/mastodon/wallet_login_e2e.sh` in the chain repo
  runs the real OIDC round trip between the two images.

**Bridge** (`mastodon.bridge.enabled`, needs `publicEndpoints.api`).
`sdapbridge` rides along as a `bridge` service that idles on
`MASTODON_TOKEN=pending`. `link-bridge` then:

1. Registers and activates the instance as a `PEER_TYPE_ACTIVITYPUB` peer
   whose id is the domain, inbound `blog_post`/`blog_reply` only. That goes
   through the same `ensurePeerActive`. The policy carries the spec's
   `bridge.authors` (author curation: `allow`, default `["*"]`, and an
   optional x/collect `collectionId`, both of which the chain requires an
   author to pass). When the spec sets `bridge.authors`, those two fields are
   `syncPolicy` fields: when the stored policy differs, the step rewrites
   them and carries the rest of the policy over as the committee left it.
   When it does not, a new peer starts at `["*"]` and the fields belong to
   the community from then on (the frontend's peer policy form); the
   launcher never rewrites them.
2. Issues the bridge account's token (`@bridgedev`, `@bridgetest` or `@bridge` by network, see the standalone bridge section) (`read write:follows`: the daemon
   follows the admitted authors so their posts reach it).
3. Has the `bridge-operator` key (master keyring, mnemonic in
   `mnemonics.json`, genesis-funded on a new launch) bond
   `service-type federation-bridge-activitypub` `min_bond_amount` via
   `MsgRegisterBridge`. An unfunded operator pauses with its address.
4. Delivers the token with one deployment update, after which the service
   `exec`s the real daemon.
5. Grants the daemon its session key (below). The operator's own key never
   reaches the provider; the SDL carries only its address.

**Other Mastodon servers.** The bridge can anchor authors from servers
other than its own instance (they follow the bridge account from wherever they are,
and the bridge account follows curated authors on any server, resolving unknown ones
through Mastodon's search). Two ways, combinable:

- **Under this instance's one peer**: list the servers in the peer
  policy's `content_hosts` on the frontend. No launcher setting; the bridge
  and the verifier read `content_hosts` from the chain.
- **As peers of their own** (`mastodon.bridge.peers`, fleet row "bridge
  peers…" on a running fleet): `link-bridge` registers and activates each
  server as an ActivityPub peer (closed: `allowed_identities` empty, unless
  the entry names `authors`, which then owns those fields as above), binds
  the same operator to it with no new stake (it shares the existing bond),
  and delivers `SDA_PEER_IDS` (this domain first, then the servers) with
  the token in one deployment update. The "bridge peers…" action stores the
  list and queues a `reconfigure` op for Mastodon and for every verifier
  that watches this chain (its `verifier-env` step updates `SDA_PEER_IDS`,
  since `verifier.peers` defaults to the bridge's list). A server dropped
  from the list is no longer watched; its peer and binding stay on chain for
  the committee to suspend or remove.

Anchored posts still need a verifier (`sdapverify`, on another host and
account): the `verifier` component below, or one run elsewhere.

**Upgrades.** The deployment runs three images: the derived web image
(web + sidekiq), upstream streaming and the bridge's sdap. The row's
"upgrade…" swaps the services already running the new image's repository
(descriptor `sideImages` names their spec keys), so an sdap image upgrades
the bridge in place, a streaming image the streaming service, and the web
image web + sidekiq; the stored spec records each under its own key, and the
row keeps showing the web image. A side image that no running service uses
(sdap on an instance without bridge or sign-in) changes nothing in the
deployment and signs nothing: the spec records it for the next render (the
move that turns sign-in on). Falling back to the image services there would
put the sdap image in place of Mastodon's web image.

**Resize** (fleet row "resize…", op `mastodon-resize`). Akash fixes a
deployment's resources (MsgUpdateDeployment changes only the manifest
hash, and a provider refuses a manifest whose resources differ from the
lease), so a new size is a new deployment, and its volumes start empty.
The op carries the data across:

1. `backup`: when Mastodon has a backup bucket and its image the backup
   tools (below), a Mastodon backup to the bucket, read back and checked
   (`backup-check`), which stays as one of the kept backups. Otherwise,
   over lease-shell from the running deployment, `pg_dump -Fc` of the
   database and a tar of `public/system` without the remote-media cache,
   each streamed as base64, kept encrypted with the secrets
   (`secrets/backups/mastodon-<dseq>/`): the dump holds every account's
   ActivityPub key and password hash. That path pauses over 256 MiB, since
   pushing it back in chunks would take hours, and says to set a bucket.
2. `render`: the SDL at the new size.
3. The relaunch steps (close, deploy, lease, manifest), preferring the
   current provider rather than avoiding it, since staying keeps the
   domains' DNS target. The domain gate then probes every domain the
   instance serves, each on its health path, and pauses naming the ones
   that do not answer, with the new ingress as their CNAME target: all of
   them after a provider change, and only the sign-in domain when a move turns
   sign-in on and stays on the provider.
4. `restore`, before anything configures the instance (which would
   otherwise create a second owner and a new bridge token): from the bucket
   as a Mastodon restore does (below), or, for a lease-shell backup:
   lease-shell has no usable stdin, so the dump goes up as base64 chunks appended
   through the command (halved on a request-line refusal) and is checked
   by digest; it restores into a scratch database, which replaces the
   empty one in two back-to-back statements; the media is unpacked; then
   Mastodon restarts, and `rails db:prepare` migrates the restored schema.
   The spec records the new size here, and the new sign-in settings when
   the move came from "settings…" (below).
5. Mastodon's configure steps, as after any placement.

The instance is down from the close to the restart, and posts made
between the backup and the close are not carried. Redis and the bridge's
state file start over; both are caches. A plain relaunch of Mastodon
starts from the latest Mastodon backup when there is one (below);
otherwise it warns that it leaves the data behind and points at resize.

**Backups** (fleet row "backups…", `mastodon-backup.ts`; ops
`mastodon-backup` and `mastodon-restore`). The database and the uploaded
media go to object storage, as chain data does, so an instance survives
its provider.

- **Bucket.** `mastodon.backup.s3` (the mesh backup's shape; the secret in
  `secrets/s3-mastodon-backup` through `secret:s3-mastodon-backup`), else
  the fleet's mesh backup bucket. A services fleet has no mesh, so it
  needs its own. Prefix `mastodon.backup.s3.path`, default
  `sparkdream-launcher/<chain-id>/mastodon` (never the mesh backup's own
  path). The dialog sets or clears it; a blank secret reuses one another
  fleet of the wallet holds for that access key. Nothing in the deployment
  changes: each script gets the settings when it runs.
- **Layout.** A backup is a folder `mastodon-<UTC time>/` holding
  `db.dump.age` (`pg_dump -Fc`) and `media.tar.age` (`public/system`
  without `cache/`), each encrypted to the fleet's age recipient. A rolling
  pair is kept: the launcher deletes the folder that falls off once a new
  backup passes its check. Records live in `mastodon-backups:<launch>`.
- **Upload** (`upload`). From inside the web container, which reaches
  postgres over the deployment's network with its own `DB_*` env:
  `pg_dump | age | s5cmd pipe`, then `tar | age | s5cmd pipe`, a `tee`
  hashing and counting each stream (the record keeps both sizes, which the
  dialog shows; backups before 2026-10-15 have none). The database goes first, so media uploaded meanwhile
  is in the tar and no restored row points at a file the backup lacks. The
  instance keeps running: `pg_dump` reads one consistent snapshot, and tar's
  "file changed as we read it" (exit 1) is accepted. Progress reads the
  current reader's bytes from `/proc`; 10 minutes without any fails the step.
- **Lease-shell.** The images have no sshd and lease-shell has no usable
  stdin, so scripts, settings and the age identity go in as base64 through
  the command (`umask 077`), and a failed write reports without the command,
  since a timeout's error would quote the bucket's secret. Scripts run
  detached under `setsid` with pid and status in `/tmp`, polled like the
  chain-data ones (`watchScriptVia`); an aborted op stops them.
- **Check** (`verify`). Reads both objects back through `s3get` and
  decrypts them to nowhere: every age chunk is authenticated, the dump must
  open as one (`PGDMP`), the media must list as a tar. One that fails is
  deleted and taken again once; a second failure pauses with what the
  hashes say (different bytes than uploaded, or the same bytes undecryptable).
- **Download** (a backup's download in the dialog, `GET
  /api/fleet/:id/mastodon-backups/:name/download`): for a copy kept outside
  the bucket. The conductor signs a link to
  each of the two objects (S3 presigned GETs, valid 24 hours) and the
  browser or `curl -C -` fetches them from the bucket directly, saved as
  `<name>.db.dump.age` and `<name>.media.tar.age`. The dialog's "save with
  the browser" does not use those links: 4everland ends a large response
  early a few percent of the time, `curl -C -` picks up from there when
  run again, and a browser's download just fails. It goes through the
  conductor instead (`GET /api/download/:ticket`, a ticket per file handed
  out with the links, kept in memory, valid as long as they are, and the
  one `/api` route that needs no session since the browser opens it
  itself), which reads the object as it arrives and asks again from the
  byte a read stopped at (`s3ObjectStream`). The files are the
  encrypted uploads, so the dialog shows each one's recorded sha256 and
  size and the commands that open them with the fleet's age key.
- **Restore** (`restoreMastodonBackup`). The dump is restored into the
  scratch database (`pg_restore` over the network, its harmless noise
  ignored; a failed download or decryption fails the step), the media
  unpacked over the volume and handed back to uid 991, then the same
  account check, swap and restart as the resize's. In place ("restore" on a
  kept backup: the instance's posts since the backup are lost), as part of
  a resize, and in a relaunch: `restore-data` after the manifest restores
  the latest checked backup when automatic restore is on (default; the
  dialog's switch). A relaunch without a bucket or backup starts empty as
  before; a restore that fails pauses, and turning automatic restore off
  then resuming starts the instance empty instead.
- **Disk.** The row shows both volumes the instance fills, media (web
  container) and database (`db`), read with `df` over lease-shell like a
  node's chain data (`componentDisk`, cached a minute); the summary line
  carries the fuller one, and one container not answering leaves the
  other's reading.
- **Schedule.** Off, daily or weekly (`mastodon-backup-schedule:<launch>`),
  run by the monitor when nothing else is active; a failed attempt also
  waits a full interval.
- **Image.** The chain repo's `Dockerfile-mastodon` adds
  `postgresql-client-14` (PGDG; the major of the launcher's `postgres:14`),
  `age` and `s5cmd`. On an older image the backup pauses naming what is
  missing and pointing at "upgrade…"; a resize then falls back to the
  lease-shell path.

**Settings** (fleet row "settings…", action `mastodon-settings`:
`registrations`, `mediaCacheDays`, and `walletLogin` merged into the current one). The new
settings are validated as a whole spec first, and nothing is written when
they fail. The path depends on whether the deployment's services change:

- **In place.** The registrations mode, the media setting and the sign-in trust floor live in
  the instance (its database and chain list). The spec takes them, and a
  `reconfigure` of Mastodon re-runs `configure-mastodon`, which sets
  registrations and re-syncs the chains. It needs no signature and causes
  no downtime.
- **Retarget.** A new sign-in domain, while sign-in stays on, changes only
  the manifest. A `retarget` (the descriptor's `retargetDoc`) rewrites the
  login service's accept list and the issuer in both services' env. It then
  sends one MsgUpdateDeployment and pauses on the new domain with its CNAME
  target until it answers; the `reconfigure` follows. What is compared is the
  domain the deployed SDL serves, not the spec's: a deployment rendered under
  an older default is brought in line on the next "settings…".
- **Move.** Turning wallet sign-in on or off adds or
  removes the `login` service, which is a new deployment. The server answers
  the first call with a warning and waits for a confirmed one. Then:
  1. The registrations mode is written into the spec at once.
  2. The resize op runs at the instance's current size, carrying the new
     `walletLogin` (`MastodonResizeParams.walletLogin`).
  3. The spec takes `walletLogin` at the restore step, so an abandoned move
     leaves the spec describing the deployment that still runs.
  4. The domain gate then covers the new sign-in domain.

### Services fleet (`kind: services`)

A fleet with no chain: no validators, sentries, genesis or mesh, only
chain-independent components several chains share: Mastodon, the landing
page, the alerts server, the battle game and the documentation site
(`SERVICES_FLEET_COMPONENTS`). It exists because a social server's life is
not a chain's: a chain fleet is reset, halted for upgrades and eventually
shut down, while an instance's identity is permanent, and with a bridge per
network (devnet, testnet, mainnet) no one chain is its natural owner.

- **Spec.** `kind: services` (default `chain`). `nodes()` and
  `resolveTopology()` return nothing for it; `network.name` names the fleet
  and the chain fields keep their unused defaults. `validateSpec` runs
  `validateServicesFleet` only: allowed kinds, at least one component, no
  `join`, no Mastodon bridge sidecar (there is no chain to anchor to), and
  headscale or publicEndpoints settings are ignored with a warning.
- **Pipeline** (`servicesSteps`, chosen by `drive` from the spec):
  validate-spec, generate-keys (an SSH key and age identity, no node homes,
  no accounts, no chain binary), render-sdls, ensure-certificate, the
  shared create-deployments / collect-bids / create-leases /
  send-manifests (they take a missing headscale as "no mesh"),
  verify-services (the domain half of verify-chain: `verifyPublicDomains`),
  configure-mastodon, finalize.
- **Fleet.** The view carries `kind`; the panel hides chain actions
  (upgrades, reset, genesis, join bundle and spec, repair, clear halt
  height) and offers only the allowed kinds to add. `requestChainReset` and
  `requestHaltUpgrade` refuse it. Shutting it down is refused while a chain
  fleet's standalone bridge links its Mastodon; closing that Mastodon warns
  about them.
- **No mesh.** Mastodon is not a mesh member. A mesh component placed here
  later would share a chain fleet's headscale through `reuseFleet`.
- **Sharing with other wallets** (`sharing.wallets`, the card's "share…",
  `POST /api/fleet/:id/sharing`). A standalone bridge's setup reaches into
  the services fleet's Mastodon with that fleet's own certificate, so by
  default only fleets of the same wallet may link one (and copy its stored
  SMTP password). The owner lists other wallets to let their chain fleets
  do the same: one person's devnet and testnet wallets sharing one
  instance. `mayUseFleet` is the one check, used by bridge-target
  resolution and `resolveSmtpPasswordSource`. Removing a wallet stops new
  links and re-links; bridges already linked keep running.
- **Drafting one.** Two actions write a services spec into the editor:
  - "New services fleet…" on the launch card (`POST /api/services-spec`,
    `servicesSpecDraft`), from scratch: the fleet name, the instance's
    domain and streaming domain (one label deep by default, for a free
    wildcard certificate), owner and size. The draft holds only `kind`,
    `network.name` and the Mastodon; `withDefaults` fills the chain fields a
    services fleet ignores (`servicesFill`: an inert token and accounts,
    one placeholder validator, no sentries or headscale, the chain's own
    components off, `network.bech32Prefix`), so a hand-written services
    spec needs no more either. `network.type` only picks placement
    defaults: unset, the audited-provider profile (a shared, long-lived
    service); `devnet` for looser, cheaper placement.
  - "services spec…" on a chain fleet's card (`GET
    /api/fleet/:id/services-spec`, `servicesSpecFrom`), for a Mastodon first
    set up in a chain fleet: its owner, registrations, size and SMTP, and
    the fleet's provider policy, key mode, infra and images, carried over;
    the bridge sidecar is dropped. The SMTP password is not put in the
    draft: `smtp.passwordFromFleet` names the source fleet, and creating the
    launch (or adding the component) reads it from that fleet's secret
    store (same wallet only, `resolveSmtpPasswordSource`) before stashing
    it as a typed one, so the secret never reaches the browser or the
    editor's saved draft.
- **Drafting one** (fleet card "services spec…", `GET
  /api/fleet/:id/services-spec`, `servicesSpecFrom`): a services fleet spec
  in the editor built from that fleet's Mastodon settings (owner,
  registrations, size, SMTP) under the name, domain and streaming domain
  asked for, with the fleet's provider policy, key mode, infra and images.
  The bridge sidecar is dropped. The SMTP password is not copied into the
  draft: `smtp.passwordFromFleet` names the source fleet, and creating the
  launch (or adding the component) reads it from that fleet's secret store
  (same wallet only, `resolveSmtpPasswordSource`) before stashing it as a
  typed one, so the secret never reaches the browser or the editor's
  saved draft.

### Standalone bridge (component `bridge`)

`sdapbridge` on its own small deployment in a chain fleet, linking a
Mastodon another fleet runs (typically a services fleet) to this chain:
`bridge.target.fleet`, resolved like the verifier's target (same wallet,
launched, running a Mastodon) and stored with the instance's domain
(`target.domain`), which its SDL and peer are named after. It renders the
sidecar's service (`bridgeService`) with a placeholder global expose, and
its configure steps are the sidecar's, generalized (`linkBridge` with a
`BridgeAccess`): the account and token are made on the target's instance
through that fleet's deployment and certificate (`bootstrapOn`,
`loadCertAt`); the peer, operator key and bond, bindings, session key and
`SDA_PEER_IDS` are this chain's. A fleet runs either this or a Mastodon
bridge sidecar (`fleetBridge` answers which), and everything keyed on "the
fleet's bridge" (sessions' host, genesis funding of the operator, the
verifier's peers, bridge peers, reset reconfigure, upgrades) follows it.

The bridge's account on the instance is named after the network it anchors
to (`bridgeAccount`): `bridgedev`, `bridgetest`, `bridge` on mainnet, or
`account` when set. The sidecar follows the same rule, so one instance
carries a bridge per network, and authors opt into each by following it.

### Content verifier (component `verifier`)

`sdapverify` (the `sdap` image) watches a chain through its public api. It
re-fetches every post a bridge anchors there, and confirms or disputes the
hash. A verifier's worth is independence from the bridge, so:

- **Own deployment, other host.** It is its own deployment. Its
  `avoidProviders` hook keeps it off whichever provider hosts the Mastodon
  the target chain's posts come from: the target fleet's own Mastodon, or,
  for a chain whose standalone bridge links a services fleet's instance,
  that one (`linkedMastodonRow`). At launch, placements are made in
  component order, so a same-fleet Mastodon's provider is known by then;
  otherwise it comes from that fleet's row.
- **Own identity.** It acts as a member (ESTABLISHED or above) of the
  target chain, never the bridge operator, which the chain enforces with
  `ErrSelfVerification`. Exactly one of:
  - `verifier.account`: a launcher-generated member. The launcher bonds and
    grants with its key, unattended.
  - `verifier.wallet`: the address of a member whose key stays in the
    user's wallet, for a chain whose members the launcher did not create
    (a devnet whose ESTABLISHED members are its founders). The bond and
    every session grant pause for that member's signature; the
    `WalletRequest` names the member as `signer`, and the pause card
    refuses to sign from another account. Before asking, the bond step
    reads the member (`query rep get-member`) and explains a trust level
    below ESTABLISHED or too little unlocked DREAM instead of asking for a
    signature the chain would refuse.

  Either way the daemon signs through a session key (below), and render
  gets only the member's address. No key material goes in the spec or the
  SDL.
- **Target.** The target is this fleet, or another fleet of the same wallet
  on this launcher (`verifier.target.fleet`). It is resolved to a launch id,
  and its account checked, at launch creation and at add-component. Peers
  default to the peers the target chain's bridge anchors for (sidecar or
  standalone), else the target's Mastodon domain. A verifier stays in the
  chain fleet it verifies: its member, bond, session key and daemon are all
  one chain's, and one verifier already covers every peer that chain's
  bridge anchors for.
- **Bond.** `configure-verifier` (launch step, or `configureSteps` after a
  placement) bonds `federation-verifier` with `MsgBondRole`, signed by that
  member, topping up to `verifier.bond` (500 DREAM by default). A DREAM
  shortfall pauses with the amount.

The same wallet and launcher still hold both the bridge's and the verifier's
keys, so this is host independence, not operator independence. validate-spec
says so. A verifier run by another member remains the independent check.

### Content scanner (component `scanner`)

`contentscan` (the `sdap` image) follows this fleet's chain through its
public api. It judges media-labelled content and the URLs inside rendered
bodies, and appends signed verdicts to a static feed. Frontends hold a
flagged body behind "Being checked" until enough trusted scanners call it
clean. The chain side is the chain repo's `docs/content-scanning.md`.

- **Serves its own feed.** An Akash volume belongs to one service, so a
  sidecar web server could not read the feed. The worker serves
  `/data/feed` itself (`CS_LISTEN=:8080`, exposed as 80 on
  `scanner.domain`), and `ingress()` health-checks
  `https://<domain>/manifest.json`. The state file and verdict key live
  beside the feed directory, never inside it; contentscan refuses to start
  otherwise.
- **Operator.** Frontends trust only ACTIVE x/service `content-scanner`
  operators, reading each one's verdict key and feed URL from its operator
  metadata. A launcher-held `scanner-operator` key (master keyring and
  `mnemonics.json`, kept across a chain reset, like `bridge-operator`) signs
  `MsgRegisterOperator` itself; the chain refuses delegation for it. It
  bonds the service type's `min_bond_amount` under `scanner.controller`, a
  commons group name (default: Commons Operations Committee) resolved to its
  policy address, or an address. Genesis funds the operator with
  `scanner.genesisBalance`. A scanner added later pauses for a wallet
  `MsgSend` of the bond, gas and session reserve.
- **Verdict key.** The ed25519 seed is generated once into
  `secrets/scanner.json`. It reaches the container as `CS_VERDICT_SEED`,
  which the start command writes to `/data/verdict.key` and unsets. The key
  outlives moves, so the published metadata stays valid. A fresh volume
  starts an empty feed, which the worker refills by re-judging from the
  chain.
- **Configure.** `register-scanner` (the `configure-scanner` launch step,
  or `configureSteps` after a placement) registers the operator once. On
  later runs it only re-publishes metadata that drifted (a retargeted
  domain changes the feed URL) with `MsgUpdateMetadata`. An UNBONDING
  operator pauses; an UNDERFUNDED one is logged.
- **Checkpoints.** The worker signs `MsgSubmitCheckpoint` through a session
  key (below) granted by the operator. Until the key arrives and the
  operator is registered, checkpoints fail and are retried while the feed
  fills.
- **Classifier.** The sdap image ships an image-safety model that the
  worker runs in-process (sexual content only), so images are checked with
  no extra service; video and other media stay unchecked. A
  `scanner.classifierUrl` replaces it with a model server.
- **Pay.** The controller council pays the operator with a recurring
  payment (`MsgScheduleRecurringSpend` in a council proposal: an x/session
  RecurringPull grant). Each period must be claimed by the grantee, and only
  the launcher holds that key. So the monitor checks hourly for a payment
  due to any launcher-held operator (scanner, bridge) and queues a `claims`
  op (`pay-claims.ts`). The op signs `MsgClaimRecurringPull` locally,
  catching up on missed periods in batches within the grant's per-day
  ceiling. A refused claim (lapsed council term, spent daily cap) is logged
  and left alone for a day.

### Session keys for the daemons (`sessions.ts`, op `sessions`)

`sdapverify`, `sdapbridge` and `contentscan` run unattended on providers the
user does not control. Their accounts' own keys stay in the launcher: the
verifier's member key holds a DREAM bond, and the bridge and scanner
operators' keys hold their service bonds.
Each daemon instead signs with an x/session SESSION_KEY grant from its
account. The daemon wraps every message in `MsgExecSession`, and the account
pays its fees from the grant's budget (chain repo `internal/sdaptx`, env
`SDA_SESSION_KEY_FILE` + `SDA_GRANTER`, or `CS_SESSION_KEY_FILE` + `CS_GRANTER`).

- **Scope.** Each grant allows one message: `MsgVerifyContent` for the
  verifier, `MsgSubmitFederatedContent` for the bridge, `MsgSubmitCheckpoint`
  for the scanner. It has a fee budget
  (`session.spendLimit`, 25 SPARK by default) and the chain's exec cap. A
  leaked key can send that one message until the budget, the cap or the
  expiry runs out, or until the grant is revoked.
- **Lifetime.** `session.days` defaults to 30 and is capped by the chain's
  ceiling. Every launcher key is narrow (at most two message types, no
  `allow_self_revoke`), so from v1.0.56 that is
  `session.narrow_session_max_expiration` (30 days; broad keys keep the
  7-day `max_expiration`), and `max_expiration` on older chains. Genesis keeps
  the reference's ceilings unless the spec sets
  `chainParams.session.maxExpirationDays`, which raises the narrow one with
  it. On a chain with a shorter ceiling the grant is shorter and simply
  renews more often.
- **Grant** (`ensureSession`). A fresh 24-word key, then one tx signed
  locally by the account: a 1-unit `MsgSend` creates the grantee's auth
  account (`MsgCreateSession` does not, and a missing account cannot sign),
  plus `MsgCreateSession`. The record goes in `secrets/sessions.json`
  (encrypted like the other secrets) before delivery, so a failure retries
  with the same key.
- **Delivery.** Over lease-shell into `/data/session-key` on the daemon's
  persistent volume, written atomically and handed to the image's `sdap`
  user. The daemon re-reads the file before every tx, so rotation needs no
  restart. Until a key is there, or while the chain rejects the grant as
  missing, expired or spent, the daemon keeps polling and holds its work.
- **Rotation.** A new key replaces the old one, and the old grant is revoked
  only after the new key is in place. This happens when:
  - there is no session yet;
  - the chain lost the grant (a chain reset, an outside revoke);
  - the daemon moved to another deployment (relaunch, re-add), since the old
    provider keeps a copy of the old key;
  - a third of the lifetime is left;
  - two thirds of the budget or exec cap is used;
  - the user asks (fleet panel "session key" button,
    `POST /api/fleet/:id/sessions/rotate`).

  A revoke that fails is kept in `pendingRevoke` and retried at the next
  renewal.
- **Unattended renewal.** Every monitor pass checks the local records
  (`sessionsDue`); once an hour it also queries each grant on chain. When
  something is due and no other op is running, the monitor queues a
  `sessions` op and drives it. Only local signing is involved, so no wallet is
  needed. A chain reset queues one behind itself. A daemon whose component
  closed or was disabled has its grant revoked and its record dropped. The
  launcher has to run at least once in every two-thirds of a lifetime (60 days
  by default); a verifier or bridge left longer idles when its key expires,
  and picks up again on the next renewal.
- **A wallet member's grant** (`verifier.wallet`, `walletGrant`). The
  launcher holds no key for the granter, so a grant or renewal pauses the
  op for the member's signature. The new key is minted and recorded with
  `pending: true` before the pause, and a resume that finds the grant on
  chain delivers that key (an unsigned resume asks again for the same key,
  until two thirds of its asked lifetime has passed). The revoke of the key
  it replaces rides in the same transaction, so the daemon waits only
  between the signature and the delivery. Renewal still starts on its own,
  but it waits on the wallet: a pause every 60 days by default. When such a
  daemon is retired, its grant cannot be revoked unattended; the record is
  dropped with a log line naming the grant, which lapses at its expiry
  unless revoked from the wallet.
- **Image.** The sdap image starts as root only to hand `/data` to `sdap`
  (a fresh Akash volume is root-owned), then drops privileges with
  `su-exec`. That is why the SDLs pass the daemon as `args`, not `command`:
  a `command` would replace the entrypoint.

### Node upgrades (day-2)

Mechanism: `MsgUpdateDeployment` with the new image tag (1 signature) +
manifest re-PUT to the **same provider** — no re-bid, lease and price
unchanged. The provider pulls the new image and restarts the container.

Before any op is created for a new image (upgrade, halt-height upgrade,
add-component with an image override, a chain reset onto another chain
image), the conductor asks the image's own registry for it
(`image-probe.ts`: Docker Hub, ghcr.io or any registry speaking the
standard API, with its anonymous token). An image the registry does not
have, serves only to a logged-in client (providers pull without
credentials), or has no linux/amd64 build is refused with nothing signed
and the spec untouched: Akash would accept it and leave the container in
ImagePullBackOff. A registry that cannot be reached or throttles refuses
nothing, and a launcher with `CHAIN_ASSET_MODE=baked` set in its
environment asks no registry.

What the restart costs depends on the role's storage:

- **Persistent volume (sentries and validators, the default)**: the `data`
  volume survives a same-lease update, and everything that matters lives on
  it — node keys, configs, chain data, `priv_validator_state.json`, and
  `TS_STATE_DIR` (so the node rejoins the tailnet with the **same IP**). An
  upgrade is then just a supervised restart: no peer re-wiring, no data
  resync, and **no double-sign window** — the sign state is intact and the
  provider replaces the container in place, so there is no zombie to race.
  The flow verifies the node comes back, re-creates tunnels correctly (the
  entrypoint re-reads env at boot), and health-gates before moving on.
- **Ephemeral (explorer/frontend)**: the filesystem is gone — but these are
  stateless, so the upgrade is just the deployment update plus an HTTP
  health gate.

Precondition for either path: step 20b must have flipped
`WAIT_FOR_CONFIG=false` in the SDL env — otherwise the upgraded container
comes up gated. The upgrade flow checks this and runs 20b first if it never
happened.

**Rolling sequencer** — upgrades execute one component at a time, gated on
monitor health: sentries first (each must reconnect and catch up to chain
head before the next starts), then validators one at a time (each must
resume signing before the next; the fleet never drops below 2/3 voting
power — with 2 validators that means strictly serial, and the dialog says
one validator will briefly miss blocks). Explorer/frontend upgrade freely
in parallel.

**Scope**: the rolling flow covers non-consensus-breaking releases. For
consensus-breaking upgrades, a guided coordinated flow: the user supplies a
halt height, the conductor sets `halt-height` in `app.toml` across all
nodes over SSH, waits for the chain to halt there, then updates every image
and restarts validators near-simultaneously (same >2/3 rule as launch step
20). The swap sends the validators' manifests before the sentries', gives
every node its push whatever happened to the one before it, and waits out a
provider that has not seen the update yet (the retrying push the rolling
flow uses): the chain resumes on the validators alone, so a sentry whose
provider refuses its manifest fails the step without keeping the chain
halted, and a retry sends only the nodes still owed. When every deployment
already carries the new version on-chain and the launcher holds no record of
the tx (signed and broadcast, its hash lost to a conductor restart), the
swap signs nothing and goes on, since Akash refuses an update to the version
a deployment already has. All three were met on the testnet on 2026-11-30.
When the release is installed by a scheduled x/upgrade plan (a
governance or council upgrade), the user also names the plan: the chain then
halts itself at the plan height, and the conductor leaves `halt-height` alone
and waits for every node's `UPGRADE "<name>" NEEDED at height: <h>` line
before the swap. It must not set `halt-height` there, because only x/upgrade's
own halt writes the `upgrade-info.json` the new binary reads to add or remove
stores, and `halt-height` stops the node earlier in the same block. Scheduling
the plan stays with the chain's governance; cosmovisor remains a non-goal for
v1.

**Pre-upgrade copy** (2026-11): the coordinated flow keeps a copy of the
chain's state from just before the new binary runs, because nothing else
leads back there once a migration has run and written wrong state (the
rollback below only covers a binary that never committed a block). When
every node has halted, `pre-copy-pick` holds one sentry that is not the
serving one back on the old image under the launcher hold; `halt-clear`,
`update-all`, `resume-verify` and `rollback` leave it out, so the rest of the
fleet upgrades and the chain resumes without waiting for the copy. The
ordinary backup steps then copy and check that sentry's data directory
(`pre-copy-hold`, `pre-copy-upload`, `pre-copy-verify`), recorded as a *kept*
backup (see "Chain-data backups and restores"), and `pre-copy-release` swaps
its image and lets it go; the new binary runs the upgrade from the halted
state and catches up. The held sentry keeps its halt in force the whole time
(the plan, or the `halt-height` that `halt-clear` skips on it and
`pre-copy-release` clears), so a hold that runs out only stops the old binary
at the same height again and the data cannot move. No copy is taken, and the
op's log and closing output say why, when the fleet has no backup bucket, no
sentry besides the serving one, or a node image without the backup tools.
After a rollback nothing is kept (the chain is on the old binary with that
same state) and the sentry is released as it is. Aborting the op while the
copy runs stops the copy and removes the hold; the sentry is then still on
the old image and needs an upgrade to rejoin.

The
monitor records each node's running version (RPC `/abci_info`), and the
dashboard warns on mixed versions lingering past an upgrade or on an
attempted downgrade.

**Rollback**: both flows record the image every chain node ran when the op
was requested, and put the nodes back on it (one more signature) when the
new release cannot run on the chain. That happens only when it is known to
be safe, meaning the new binary never committed a block: its log names a
startup failure no wait fixes (the stored state no longer decodes, replay
diverges, or an upgrade name mismatch; `incompatibleReleaseReason`), or it
never came up at all (rolling: the node never served RPC; coordinated: the
chain head never reached the halt height). The rolling flow rolls back the
failing node and leaves the rest untouched; the coordinated flow swaps
every node back in one batched tx, and since halt-clear already reset
`halt-height`, the old binary resumes the chain where it halted. A node
that came up and then stalled is not rolled back, because the new binary
may already have written state the old one cannot read. Either way the op
ends on an error that says what happened, and aborting it dismisses it.
Seen live 2026-09-30: v1.0.48 reused x/rep param field numbers with new
types and no migration, so the rolling flow's first sentry died at the
handshake (`wrong wireType = 0 for field MaxTipsSentPerEpoch`).

**Possible later: a guided network rollback.** The pre-upgrade copy is taken
and kept, but putting a fleet back on it is still done by hand. An op could
do it: stop every node, restore the kept copy on each (the restore script
already keeps a validator's own signing watermark), put the old image back
and start the nodes with `--unsafe-skip-upgrades <height>` when the halt was
a plan's. It is not built, for two reasons that the op would have to face
first. It discards every block produced since the upgrade, which is a
decision for the chain's community and not something a dashboard button
should make easy. And it makes every validator sign the discarded heights
again with different blocks: anyone holding the discarded blocks can submit
that as double-sign evidence on the restored chain while the evidence is
within its age limit, and x/slashing tombstones the validator. The chain
repo's `docs/chain-upgrades.md` ("When an upgrade goes wrong", case 3)
describes the alternative of restarting from the copy as a new chain, with a
new chain id. A guided flow would need to offer that choice, and would need
a fleet with more than one operator to coordinate outside the launcher.

### Chain reset (day-2)

For state-breaking upgrades (and devnet iteration generally): wipe all
chain state and restart from a rebuilt genesis on the SAME deployments —
no new leases, providers, mesh, or DNS. The posted spec replaces the
stored one; genesis-shaping fields — accounts + members, chainParams,
token — are free to change, while everything the deployed fleet embodies
(topology, domains, resources, key mode) is frozen and rejected with a
pointer to the right op.

Stopping the chain is NOT a pkill: after persist-start the entrypoint
execs sparkdreamd as PID 1, so killing it just restarts the container into
a self-healed running node (observed live: a reset's wipe raced the
restarted process and failed). The reset instead flips the deployments
back into the entrypoint's own wait mode (`WAIT_FOR_CONFIG=true` — the
"container alive, upload config/data" state the image was designed with)
and out again — two batched MsgUpdateDeployment txs, fee-free, convergent
per node like retarget so re-runs and already-flipped nodes skip cleanly.

Flow: halt (wait-mode flip + kill stragglers — once the env is on-chain,
any restart lands stopped) → wipe the account keyring and regenerate it
against the edited account list (fresh mnemonics; the fleet-bundle export
is the escape hatch for old ones) → fresh genesis skeleton under a bumped
chain-id (an edited `chainIdSuffix` is honored if it moves forward) → the
launch genesis pipeline re-runs (reference overlay, members, chain params,
accounts, gentxs — external operators re-sign in the browser since the
docs sign over the chain-id) → relaunch bundles re-packed → optional image
swap while everything is stopped (one more batched update + the flat
upgrade fee) → per node `comet unsafe-reset-all`, new genesis uploaded,
client.toml chain-id fixed → resume flip, sentries verified first, sentry
socat tunnels re-issued (container restarts kill SSH-issued listeners),
block-production gate. The frontend and explorer embed chain identity in
their env (CHAIN_ID/CHAIN_NAME, denoms, display symbols — the Keplr
suggest-chain payload and the explorer's runtime chain config), so both
ride the resume tx, gated on their domains answering again: the frontend
SDL re-renders wholesale (it has no placeholders), the explorer's env is
patched in place so the persist-start-resolved tunnel targets survive.
Explorer images before v1.0.6 ignore the chain env and serve their baked
ping-pub config — the runtime chain config (entrypoint renders
/chain-config.json from env, app prefers it over the baked chains) lives
in the explorer repo from v1.0.6. The bumped chain-id is what makes the restart
signer-safe: softsign `priv_validator_state` is reset with the data dir,
and tmkms keys its state per chain-id (the flow pauses before the resume
until the user updates `chain_id` in tmkms.toml and the privval probe
passes). Node keys, consensus keys, tailnet IPs, and SSH endpoints all
survive.

Components that set things up on the chain stay where they are, but what
they set up does not survive: Mastodon's ActivityPub peer, its bridge
operator's bond and this fleet's verifier's bond. The reset queues a
`reconfigure` op behind itself that runs those kinds' `configureSteps` on
the existing deployments (peer registration and activation, bridge bond,
verifier bond, session keys; wallet pauses where the launcher holds no
key), ahead of the `sessions` op. A relaunch would do the same but move
the component, and Mastodon's database with it. The bridge operator's key
is the one generated account kept across the rebuilt keyring: the running
bridge's env names it as its granter, so `createNamedAccounts` keeps its
mnemonic and `ensureBridgeOperatorKey` imports it back (`keys add
--recover`, the mnemonic on stdin), and the new genesis funds the same
address.

### Removing a component (day-2)

A closed service component keeps its fleet row, and the spec keeps enabling
it, until it is **removed** (the row's "remove" button, fleet action
`remove`, `FleetService.removeComponent`). Removal needs the row closed and
no op running on it. It sets `topology.components.<key>.enabled` to false,
keeping the other settings for a later add, and deletes the row and its
health entry. It refuses a removal the spec would not validate without, so
a verifier that checks a Mastodon's peer is removed before the Mastodon.
`materialize` skips launch-time outputs of service components the spec no
longer enables, so a component deployed at launch does not come back.
Nothing on chain or in the secret store is touched: a peer, a bond, a
Mastodon's keys and the bridge operator's key all wait for a re-add, and
the next `sessions` op retires any grant whose daemon is gone.

### Repair (day-2)

The **repair op** (fleet-panel button, "repair fleet") reconciles a fleet
against reality and fixes what has drifted, in place. It is one op made of
independent passes, so a repair added later joins it rather than becoming
another button the operator has to diagnose their way to.

Three rules hold the umbrella together, since every pass shares one action
and one confirm dialog:

1. **Convergent** — a pass that finds nothing wrong changes nothing and costs
   nothing, so a run on a healthy fleet is free to click.
2. **Narrow** — it touches only what is actually broken. A pass that would
   restart a healthy component to fix a broken one does not belong.
3. **Priced up front** — whatever it can cost (a restart, a signature) is
   named in the pre-action guard, because the operator agrees to the *op*,
   not to one pass. A repair too expensive to state that plainly should
   report the problem and let the operator pick the op that fixes it.

Most passes serve one failure, described below: a component's mesh
address moved and the fleet kept dialling the old one. Two more:
- **mesh-peers**: a sentry with `allow_duplicate_ip = false` gets `true`
  and a restart (only the ones that change). Under userspace tailscale every
  mesh peer reaches a node from 127.0.0.1, and the validator link is a local
  tunnel too, so CometBFT's duplicate-IP filter refuses all but the first
  peer, closing the rest before the handshake ("secret conn failed: EOF" on
  the dialer). The sentry template said `false` until 2026-10-04, when
  devnet's sentry-0 kept only its val-0 link and refused a second sentry and
  a resize's staged copy. New sentries render with `true`, a relaunched or
  added one is corrected after its bundle unpacks, and a resize's `sync`
  step opens the sentries it syncs from (then restarts the staged node, so
  it dials at once instead of waiting out CometBFT's redial backoff).
- **dns**: with the launcher's Cloudflare token, every public domain that
  does not answer is pointed at where its component runs now (CNAME, or
  CNAME and Origin Rule for sentry-0's API and RPC); domains that answer are
  left alone, so a record pointed elsewhere on purpose stays.

#### Mesh addresses

Tailnet addresses move. A component relaunch or a headscale re-key hands out
a different IP, and everything still naming the old one goes dark: a sentry
whose `TS_TUNNEL_<v>` aims at a dead validator address never peers, an
explorer tunnelled to a moved sentry serves nothing. The relaunch op repairs
its own blast radius (persist re-aims the counterpart sentries, mesh-clients
the explorer), but an address can go stale outside a relaunch — a re-key, an
aborted op, a relaunch whose dependents were not placed at the time — and
then the only cure was relaunching the *dependents*: new providers, fresh
volumes, an escrow cycle, all to change one env line.

Repair corrects what the launcher *believes* before acting on it — a repair
driven off a stale record only bakes the wrong value in deeper:

- **endpoints** — where each component answers SSH, re-read from its
  provider's lease status (the forwarded port for 2222). The port is
  provider-assigned, so a container recycled out of band comes back on a
  different one, and the recorded endpoint then answers nothing: every later
  pass reads that component as unreachable, and repair could neither touch it
  nor fix it. The provider is the authority here, exactly as at launch. A
  provider that cannot be reached, or a lease with no forwarded 2222, leaves
  the recorded endpoint alone — it is no evidence the endpoint moved.
- **addresses** — every reachable mesh component is asked
  for its live tailnet IPv4, and a component row that disagrees is corrected,
  along with the launch's `await-mesh` table (what the tmkms checklist, the
  signer panel and later relaunches read). This is what makes the launcher's
  state self-healing after work done outside it: a deployment bounced by hand
  in Akash Console comes back on a new forwarded port *and* a new mesh
  address, the launcher discovers both instead of being wedged by them, and
  every link repaired from the stale record would have been repaired *wrong*. A
  component that cannot be reached, or is off the mesh, keeps its recorded
  address — silence is not evidence the address changed, and erasing it would
  strand links that still correctly name it.

Then the two places that actually hold an address, each needing its own
treatment:

- **mesh-env** — tunnel targets in the SDL: a sentry's tunnel to its validators' p2p port,
  the explorer's to its sentry's LCD and RPC. This is a deployment update:
  rewrite the SDL, one batched `MsgUpdateDeployment` across the affected
  deployments (one signature), re-push the manifests. The push restarts those
  containers, and that restart is what re-creates the tunnels on target.
- **peers** — `persistent_peers` in config.toml on the volume: a validator dialling
  its sentries, sentries dialling each other. A validator line that names the
  validator itself, misses one of its sentries, or reaches its first sentry at
  a bare tailnet IP is rebuilt whole the way step 18b writes it (mesh-env adds
  the `TS_TUNNEL_PEER` env a pre-tunnel validator lacks); otherwise stale
  tailnet addresses are re-aimed in place.
  This is an SSH edit plus a process restart; nothing on-chain changes, so no
  hash can drift. Entries are matched by *node id*, so the rewrite is exact:
  a `127.0.0.1` entry (a sentry reaching its validator through a tunnel, which
  the env pass owns) and a public hostname (a join-mode peer, deliberately off
  the mesh) are both left alone — rewriting either would undo the design.
- **gas-price** — `minimum-gas-prices` in every node's app.toml, and in the
  launcher's node copies and relaunch bundles, brought back to the spec's
  `token.minGasPrice` (`convergeGasPrice`; sentries first, only changed nodes
  restart).

### Minimum gas price

`token.minGasPrice` is a price **per gas unit** in the base denom (0.025 is
typical, 0 on a devnet), not a fee. The chain repo's `chain.env` once carried
`MIN_GAS_PRICES="25000<denom>"` on every network, a `--fees` amount pasted
into the per-gas field: at 200,000 gas that charges 5,000 whole tokens per
transaction. Copied into the testnet's spec, it bit twice: the live nodes were
hand-corrected to 0.025, and on 2026-10-02 a sentry relaunch booted the launch
bundle and brought 25000 back on the public RPC (and the relayer's funding and
Hermes config read the same wrong price). Guarded now at every layer:

- **Validation:** `minGasPriceProblem` refuses a price at or above
  `MAX_MIN_GAS_PRICE` (1, the chain repo's own CI bound) wherever a spec is
  checked (launch, ops, join specs), naming what a transaction would cost and
  the likely intended value. The fleet card shows the same message for a
  stored spec that predates the check.
- **gas price…** (fleet action, op `gas-price`): sets the value on a running
  fleet and converges it everywhere it lives (`convergeGasPrice`): the spec,
  the node copies, the re-packed bundles and each live node.
- **Relaunch:** writes the spec's value into the relaunched node's app.toml
  before it starts, whatever the bundle says.
- **Repair:** the `gas-price` pass above catches hand edits and any other
  drift.

Like restore, repair's steps compose **before** the launch's own rather than
after (`PRE_LAUNCH_OP_KINDS`). A fleet dialling dead addresses does not gossip,
so it produces no blocks, so `verify-chain` fails — the launch parks on the
exact condition repair exists to cure, and behind that failure the op would
never start. Seen live: a repair clicked on a launch parked at `verify-chain`
sat with no step rows at all, while the spinner on screen (the *launch's*
step) read exactly like a repair that was working. Running first means a
parked launch is no obstacle, and the launch's own steps then re-run against
the repaired fleet.

Convergent and quiet, per rule 1: a link already naming the current address
is skipped, its component is never restarted, and a re-run does nothing. The
guard states the cost — the corrected components restart, so a sentry's public
RPC and LCD blink and a validator misses the blocks it is down for — and that
nothing is redeployed, no volume is touched and no escrow is spent.

### Block archive restore (day-2)

A node whose block history is missing (a fresh node, a state-synced one,
a rebuilt volume) fills it in from the chain's block archives with the
**restore op**, the fleet-panel button beside restart on every validator
and sentry. It runs the chain binary's own
`sparkdreamd replay-from-archive --home /root/.sparkdream --archive-dir
<dir> --validate true`, which reopens the node's blockstore, state and
application databases and replays every archived block through the ABCI
app.

Two properties of that command shape the op. It needs the databases to
itself, so sparkdreamd has to be **stopped** for the whole run; and it
prints a progress line every five seconds for as long as the replay
takes (hours on a full archive), which is what makes driving it by hand
untenable — Akash Console dies on the output volume, and losing the
shell takes the replay with it. So the op detaches the process
(`nohup`, output to `replay-archive.log` in the chain home, exit code to
`replay-archive.exit`) and polls: it logs only the height reached, about
one line every two minutes, and never streams the raw output anywhere.
The log is deliberately *not* mirrored to the container's stdout the way
the node log is (§ step 16), so the provider log stream — and the fleet
view's logs button — stay usable while a replay runs.

Steps: **find-archive** resolves where the archives are (an explicit
directory, `~/.sparkdream/archives`, `.../archive`, or the chain home
itself) and, finding none, unpacks any uploaded `.tar.gz`/`.tgz` whose
listing contains `blocks_*_to_*.jsonl.gz` into `~/.sparkdream/archives`,
flattening one level — the upload action writes files verbatim and the
operator never holds the SSH key, so nothing else on the box can open a
tarball. With still nothing found it parks at AwaitUser asking for the
upload. **stop-node** kills sparkdreamd and confirms it is gone (escalating
to `-9`), since the LevelDB lock is what the replay would fail on.
**replay** starts the command detached — or re-attaches to one already
running, so a conductor restart or a re-run of the op never starts a
second replay — and polls to the exit code, failing with the log tail on
a non-zero exit, and on a process that vanished without one (a container
restart mid-replay; the replay resumes from the committed height, so the
remedy is simply to run restore again). **start-node** brings sparkdreamd
back up on the restored state and verifies the process is alive.

**Showing where it is.** A run of hours needs more than a heartbeat, but
an append-only step log is the wrong place to put it: a line per poll is
the output volume the op exists to avoid. So each poll rewrites a
`progress_json` on the op row itself (label, current and target height,
percent, blocks/s, ETA, elapsed), which the fleet endpoint hands to the
UI as `op.progress`; the step log keeps its one line every two minutes.
It is drawn in two places, because the replay is watched from both: on
the **running `op<id>:replay` step row** in the launch step list (where a
long op is otherwise a spinner with nothing beside it) and on the fleet
panel's active-op chip. The target height comes from the archive file
names — the highest `blocks_<from>_to_<to>` on the node, with the lowest
`from` as the floor, so archives that start well above block 1 do not
read as 0% when they are nearly done (an explicit `--end-height` wins
over both). `find-archive` records it, and **replay** re-derives it when
that step's checkpointed output has none, so a replay begun before the
range was recorded still gets a bar rather than running bar-less for
hours. Archives not named that way report a height and no percentage. The
rate is
measured between samples of the *current* step run, not from block zero:
a re-attach joins a replay already hours in, and dividing its height by
this run's elapsed time would claim a rate several times the real one and
an ETA in the past. The position is cleared when the op finishes and left
in place when it fails, where it says how far the replay got.

Unlike every other op, restore's steps compose **before** the launch's
own rather than after. Op steps normally run only once every launch step
is done, which is right for a relaunch and wrong here: a node with no
block history is usually why the launch is parked in the first place
(`verify-chain` failing on a chain that produces nothing is the exact
state restore fixes), so behind that failure the op would never start.
Seen live on the first restore: the op sat with no step rows at all
while the operator watched the node for a replay that could not begin.
Running first means a parked launch is no obstacle, and the launch's own
steps then re-run against the restored node.

Requesting a restore on a *validator* warns first (the 409-confirm
pattern shared with close/unjail): the node signs nothing for the whole
replay, on a single-validator fleet the chain stops with it, and long
enough offline is a downtime jail. Nothing here touches a deployment or
a manifest, so no on-chain hash can drift (§ relaunch).

**Reset data.** Replay only ever appends from the node's committed
height — it cannot fill in history *below* it (upstream lists backwards
fill as a future enhancement). Rebuilding a full archive node from block
1 therefore starts from an empty database, which the **reset data**
action on any validator or sentry provides: stop the node, confirm it is
gone, `sparkdreamd comet unsafe-reset-all --keep-addr-book`, and leave it
stopped. Stopped is the point — a restart would re-sync from peers and
carry the height back up, which is exactly what the following restore
needs not to happen. It is a direct SSH action rather than an op (it
takes seconds, and queuing it behind a launch would defeat it), and it
warns first with what it destroys: every block and the app state, the
validator's silence until it is back at the head, the single-validator
case where the chain stops with it, and — softsign only — that the wipe
also clears `priv_validator_state.json`, the file that prevents signing
twice at one height (tmkms keeps that watermark on the signer, out of
the reset's reach). Node key, consensus key and the address book
survive, so the node keeps its identity and its peers.

### Node resize (day-2)

Fleet row "resize…" on a validator or sentry, op `node-resize`
(`node-resize.ts`). Three tiers (`NODE_SIZES` in `@sparkdream/launch-spec`),
per role:

| tier | validator | sentry |
|---|---|---|
| small | 1 CPU, 4Gi, 20Gi data | 1 CPU, 4Gi, 10Gi data |
| standard | 1 CPU, 8Gi, 50Gi data | 2 CPU, 8Gi, 20Gi data |
| large | 2 CPU, 16Gi, 100Gi data | 4 CPU, 16Gi, 50Gi data |

`standard` is exactly the profile default, so fleets launched before tiers
existed read as standard, except sentries launched before the standard
sentry's data volume went from 8Gi to 20Gi (2026-10-04): those read as
`custom` until resized. The resolved size of each node is
`infra.nodeSizes[key]`, else `infra.roleSizes[role]`, else the tier its
role's `infra.resources` matches, else `custom` (hand-edited resources);
`render-sdl` and the cost estimate read the per-node value
(`nodeResources`).

**At launch** the wizard's Configure step, the form view, and a settings box
under the YAML editor (where a join draft opens) offer a size per role
(`infra.roleSizes`, dropping that role's `nodeSizes` entries) and who picks
the bids: automatic, the node bids only (`providers.components.validators`
and `.sentries` `manualBid`), or every bid (`providers.policy.manualBid`).
These edits go through `apps/web/lib/spec-edit.ts`, which edits the YAML
document in place so its comments (a join prefill's notes) survive.

**Disk.** `GET /api/fleet/:launchId/:dseq/disk` reads `df -Pk` of the node
home (the data volume) through lease-shell, cached a minute per dseq. The
fleet view polls it once a minute and shows the free space on each node row
(amber from 80% used, red from 90%) and the full figures in its details.

Akash fixes a deployment's resources, so a resize is a new deployment. A
relaunch-style close-then-replay would leave the node down for the whole
replay, which grows with the chain. The op instead **syncs first, then cuts
over**, and it **full-syncs** (block 1 onward from the fleet's own nodes)
rather than state-syncing: a state-synced node holds no blocks below its
snapshot, and on a launcher-genesis fleet the fleet's nodes are the chain's
full history, which later relaunches replay from. Join fleets state-sync, as
their relaunches do.

1. `render`: the node's current SDL with the new compute resources (text
   edit, `withNodeResources`), its `accept:` hosts commented out
   (`holdAcceptHosts`): a second lease claiming sentry-0's public API/RPC
   hosts on the same provider could take their traffic over to a node that
   is still syncing. The bid filter still requires custom-domain support.
2. `deploy`, `lease`, `manifest`: the relaunch's own steps against that
   staged SDL; the component row does not move. The lease stays on the
   current provider (`stayOn`) when it bids and the policy accepts it.
   Otherwise the step parks with every bid and the reason ("its current
   provider did not bid", or why its bid was passed over), and the operator
   either leases the policy's pick ("auto-lease", `bidChoice` provider
   `auto`) or picks a bid of their own. `auto` is refused for an up-front
   manual pick, where the operator has already declined the policy.
3. `stage`: the node bundle goes onto the new volume without the consensus
   key; config.toml is saved as `config.toml.resize-orig`, then pointed at
   generated key files (`resize_sync_*`, so the node runs as an anonymous
   full node under its own node ID), `priv_validator_laddr` cleared, pex
   off, and `persistent_peers` set to every sentry plus the node being
   replaced, each through a local tunnel (17100 upwards). The node is
   started over SSH (the deployment stays in wait mode).
4. `sync`: polls the new node's status against the fleet's head and
   publishes height, rate and ETA as op progress, until it is caught up
   (up to 72h; resuming re-attaches). A node that stops is restarted on the
   sync config.
5. `cutover`: waits for the staged node to be at the head again, stops it,
   then **retires the old node in place**: its config is saved as
   `config.toml.pre-resize` and pointed at generated `resize_retired_*` key
   files, and it restarts. The op waits until its status reports another
   node ID: from then on it signs nothing and the real node ID is free. For
   a softsign validator, the old node's `priv_validator_state.json` (now
   final) is read; the staged node gets its launch config back, the
   consensus key from the bundle, and that watermark, so it can never sign
   at or below a height the old node signed. A failure before the row
   moves restores the old node's config and restarts it, and puts the
   staged node back on its sync config. The row then moves to the new
   deployment, the SDL (with its hosts back) replaces the component's, and
   `infra.nodeSizes[key]` is recorded in the stored spec.
6. `configure`: the relaunch's wiring (`wireMovedNode`): advertised
   address, tailnet IP, own peers and tunnels, counterparts re-aimed.
7. `start-node`: started at once over SSH, so the node is down only from
   the retire to here (about a minute) rather than until persist's
   signature.
8. `close-old`: closes the retired old deployment.
9. The relaunch's `persist` (stopping the SSH-started process cleanly
   before the push re-creates the container), `await-signer` for tmkms
   fleets (the validator moved to a new mesh address), and `mesh-clients`.

Guards: chain nodes only, active, launch finished, not already that size,
no other move of the node in progress and one resize per fleet at a time
(a relaunch of a node being resized is refused too). The data volume of
the new size must hold what the node keeps now with 20% room (`du` over
SSH). The confirmation lists the sync duration and double cost, the cutover
downtime (softsign: about a minute; tmkms: until the signer is repointed),
a single-validator chain halting during the cutover, sentry isolation, and
DNS for sentry-0's public hosts if the provider changes. Other ops queue
behind the resize while it syncs.

Abort: before the cutover, the staged deployment is closed and the old
node is un-retired if a failed cutover left it so; the sync wait checks the
op's status every poll, so it stops within one. While `cutover`,
`configure` or `start-node` is running the abort is refused: undoing the
retire while the new node is being given the key could leave both nodes
signing, or neither. After the cutover, the new deployment is kept (it is
the node) and the old one closed if still open.

The engine skips the remaining steps of an op aborted during the current
drive (the step list is fixed per drive), and a step of it that was
mid-run leaves no row behind. Before this, those steps ran on and mostly
failed on their deleted inputs.
The staged dseq is counted as the launcher's own in the fleet view, not as
an unmanaged deployment.

### Public peering & the join bundle

The sentry layer is designed to be the chain's public edge: the sentry SDL
exposes P2P 26656 `global: true` ("so other nodes can join the network"),
sentries run `pex = true`, and `private_peer_ids` (every validator's node
ID, on every sentry) keeps the validators out of gossip. As launched today the port is nevertheless unusable by
strangers: Akash forwards 26656 to a provider-assigned random port while
`external_address` stays `""` (so the sentry advertises a
container-internal address, which also poisons PEX gossip), nothing
publishes the sentries' node IDs, and there is no genesis download. Two
additions make a launched chain actually joinable (they also unblock
fully *manual* joiners following the chain repo's
`DEPLOYMENT.md`/`state-sync.md` path, independent of join mode below):

- **`advertise-peers`**: part of each sentry's config rendering at
  upload time (step 16), once the forwarded 26656 port is readable from
  lease status (same extraction step 15 already does for SSH/RPC ports):
  set `external_address = "<provider-host>:<forwarded-port>"`. Forwarded
  ports are lease-scoped, so a relaunch (new lease) re-renders it
  automatically by re-running steps 12–20, and upgrades (same lease) keep
  it. Validators are untouched: no public port, `pex = false`, mesh-only,
  exactly as before.
- **Join bundle**: `GET /api/fleet/:launchId/join-bundle` plus a "join
  bundle" download button on the dashboard. A public JSON document
  computed live from lease status (so it can never carry stale ports)
  with `chainId`, `bech32Prefix`, the token block, the fleet's current
  `sparkdreamd` image tag, a genesis URL + sha256, `peers` (each sentry's
  `<node_id>@<host>:<port>`), and ≥2 state-sync RPC endpoints (the public
  `rpc.` domain plus per-sentry forwarded 26657 ports; fewer than two
  fails the export loudly, since the joiner's schema and CometBFT's
  rpc_servers both require two). The joiner cross-checks the trust hash
  across two of those RPCs, which only means something when they are
  backed by DISTINCT sentries (two URLs terminating at one node verify
  that node against itself). Mainnet bundles therefore require two
  sentries; testnet/devnet single-sentry fleets export with a `notice`
  saying the cross-check is self-referential. Either way the origin
  operator is the trust root (see "Trust model"), and a cautious joiner
  can put any independent RPC they know into `join.stateSyncRpcs`.
  The sha256 is over the CANONICAL JSON of the genesis document
  (normalized to the CometBFT GenesisDoc shape, then recursively
  key-sorted), so the SDK's on-disk genesis.json, the same document
  re-serialized by a CometBFT RPC's `/genesis`, and an RPC-wrapped copy
  all verify identically (the two formats differ in `consensus.params`
  vs `consensus_params`, app metadata, `app_hash` null vs "", and
  initial_height type; observed live on the first devnet join). The default genesis URL is a
  sentry RPC `/genesis` (CometBFT caps the response on grown chains; the
  origin's "download genesis" file, hosted anywhere, also works; genesis
  is equally served at `GET /api/launches/:id/genesis`). Everything in
  the bundle is public information; the origin operator hands the JSON to
  prospective operators out of band.

**From bundle to spec.** The bundle's fields land in four places in a
spec (`join`, `network.bech32Prefix`, `token`, `images.sparkdreamd`), so
transcribing it by hand is where a joiner mistypes the one field whose
mismatch is silent (the image). Two editor helpers do the fanning out,
both producing a DRAFT that leads with its own caveats as YAML comments,
exactly as "prefill from genesis.json" does, and neither is a spec to
launch on sight:

- **Prefill from join bundle** (`POST /api/join-prefill`): the joiner's
  side. The bundle plus a one-validator/one-sentry skeleton on profile
  defaults; everything the bundle cannot know (providers, resources,
  headscale domain, the stake, key custody) arrives as a note.
- **Join spec** (`GET /api/fleet/:launchId/join-spec`, a fleet-card
  button next to the bundle download): the origin operator's side, for
  growing their own chain. The fleet's stored spec carries over, so
  resources, provider policy and key mode are not retyped, minus the
  genesis-shaping fields validate-spec would reject anyway and minus the
  fields whose reuse is quietly wrong: the operator addresses (one
  address can hold one validator, and `create-validator` SKIPS an
  address that already has one, so the launch would finish green with a
  synced but unbonded node), the pinned `consensusPubkeys` (two nodes on
  one consensus key double-sign), the monikers, the public endpoints and
  component domains the origin's ingress already answers, the headscale
  domain (a suggestion in the same zone replaces it) and its S3 backup
  (two fleets into one bucket path). The providers hosting the origin's
  own validators and sentries are seeded into the new pair's exclusions:
  a second pair sharing a provider with the first is not a second pair
  for anything that takes the provider out.

No new sync machinery is needed: snapshot production is already on
(`snapshotInterval`, §4 `sentrySettings`, whose "so later joiners can
sync" comment was written for exactly this), so a joiner state-syncs off
the sentry RPCs.

### Join mode: sovereign third-party sentry/validator sets

A spec with a `join` block (§4) launches nodes onto an EXISTING chain
instead of creating one. The intended user is a third-party operator
running their **own launcher instance**: their wallet pays for compute,
their headscale is their own private validator↔sentry mesh, their
consensus and operator keys are generated on and never leave their
machine, and the only thing that crosses between operators is the public
join bundle. This is deliberate: sovereignty is the point, not fleet
growth for the origin operator (though nothing stops the same person
using join mode to expand). The origin fleet and the joined fleet never
share a mesh, an SSH key, or a launcher database.

**Spec semantics.** `join` carries the bundle's fields inline (chainId,
genesis URL + sha256, public peers, state-sync RPCs; paste the bundle
values in), with the sha256 pinned in the spec so the genesis host is
not trusted for integrity (pin required on mainnet; testnet/devnet get a
warning). `validate-spec` enforces the complement of the normal rules:
`accounts.initial` and the chain-level `chainParams` sections (staking,
gov, mint, distribution, slashing) are rejected (they already exist on
the live chain) while node-local knobs survive: `token` (renders min
gas price; the bond denom is verified against the fetched genesis),
`chainParams.consensus`, `chainParams.validatorDefaults` and
`accounts.validatorSelfDelegation` (they parameterize the
create-validator tx below, exactly as they parameterize gentxs in a
normal launch). `network.name` still names the fleet and monikers;
`network.chainIdSuffix` is ignored (the chain id comes from the join
block). Topology: validators (≥1, `generated` or external operators as
usual, §3) + sentries (≥1) + headscale; explorer/frontend remain
optional (they only consume the pair's own sentry endpoints);
`publicEndpoints` optional as usual. Run the image the bundle names:
a joiner on a different binary version than the live chain will
state-sync into an apphash divergence or fail to sync at all.

**Phase plan deltas** (everything not listed runs unchanged):

- *Phase A (join variant)*: `generate-keys` unchanged (node keys,
  consensus keys, SSH keypair; a mnemonic only for `generated`
  operators). `build-genesis` and all gentx steps are replaced by
  `fetch-genesis`: download, verify the pinned sha256, distribute to node
  homes. `render-configs` adds the join wiring: sentry
  `persistent_peers` = bundle peers + its own validators (local tunnels
  as usual); sentry `[statesync]` enabled, `rpc_servers` from the bundle,
  trust height/hash fetched live at render time (latest height minus an
  offset, cross-checked against two bundle RPCs). The validator side is
  byte-identical to a normal launch: it peers only with its own sentries
  over the pair's own mesh.
- *Phases B–E*: unchanged: own cert, own headscale, own
  deployments/leases (the launch service fee applies; it is a new
  fleet), own mesh wiring and tunnel patching.
- *Phase F (join variant)*: start-chain first re-resolves the state-sync
  trust anchor and rewrites it into every node's config over SSH (the
  render-time anchor can outlive the light-client trust period when a
  launch pauses on signatures for days). Then **sentries first**, gated
  on state sync completing and catching up (`/status`
  `catching_up = false`, polled ~20 min; snapshot restore takes
  minutes), then validators, which **state-sync too**, off their own
  sentries: a state-synced sentry's blockstore starts near chain head,
  so a validator could never block-sync from height 0. The validator
  gate polls the in-container RPC over SSH for up to ~60 min (its
  sentries serve their first snapshot only when the chain next crosses
  a snapshot-interval boundary), so Phase G only ever bonds a synced
  validator. A validator's light client gets its OWN sentry as primary,
  proxied to `127.0.0.1:26658` by a socat tunnel over the mesh, with
  the bundle's RPCs kept as cross-check witnesses (the relaunch
  configure step does the same). The bundle RPCs alone are fragile
  from an arbitrary provider: they ride non-443 forwarded ports that
  egress-filtered hosts block, and tailnet IPs are not directly
  dialable under userspace tailscale — observed live when a relaunched
  validator's state sync died with "no witnesses connected" on a
  provider that refused all non-443 egress. For p2p, join validators get
  the same public-first peering as step 18b (probe the own sentry's
  public p2p port from the validator, peer directly when open); a
  validator stuck on the mesh fallback additionally dials OUT through a
  local proxy (`127.0.0.1:16657` → sentry p2p), so the link can be
  re-established from either side instead of waiting out the sentry
  dialer's exponential backoff after validator downtime. No 2/3 start coordination; the chain is already live. As
  each node catches up, start-chain flips its `[statesync] enable` back
  off (tidiness: CometBFT skips state sync on a non-empty data dir
  anyway). `persist-start` (20b) and `verify-chain` run as usual.
  Joined sentries get
  `advertise-peers` and their own join bundle like any fleet, so the
  chain's public edge grows with each joiner.
- *Phase G, `promote-validator`* (optional; stopping before it ends the
  launch as a sovereign synced sentry/full-node set, a valid product for
  RPC operators):
  1. `await-funds`: the blocking banner shows each operator address and
     the required amount (`validatorSelfDelegation` plus the tx fee) and
     re-checks balances through the pair's own sentry RPC on each
     resume. How funds arrive is out of band (origin treasury, a
     transfer from another member): the launcher cannot conjure stake,
     and this is the one step where the joiner needs the origin
     community's cooperation. Already-bonded operators skip the check,
     so a resumed or repeated run never re-demands funds.
  2. `create-validator`: `MsgCreateValidator` (consensus pubkey from the
     validator's home, self-delegation, commission from
     `validatorDefaults`, moniker), signed per operator mode (§3):
     `generated` → conductor keyring; external → browser/Ledger via the
     existing signing loop. Unlike a gentx this is an *online* tx (real
     account number and sequence, real fee in the chain's fee denom),
     broadcast through the pair's own sentry RPC, with
     `experimentalSuggestChain` now pointing at live endpoints.
     **Bond gate**: immediately before each broadcast the step re-probes
     the validator's in-container RPC and requires `catching_up = false`
     at (within a few blocks of) the sentry's current head. The
     start-chain sync check is minutes-to-days stale by now (await-funds
     pauses indefinitely, and persist-start's manifest push restarts the
     containers), and a validator bonded while its node is silent is
     downtime-jailed within the first signed-blocks window — observed on
     the first devnet join (bonded 20:35:36, jailed 20:37:21, zero
     blocks signed, 1% of the stake slashed).
  3. `verify-bonded`: the validator appears in the validator set as
     BONDED. Multi-validator join specs repeat G per validator.
  4. `verify-signing`: bonding proves the chain accepted the stake, not
     that the node signs. This step watches `x/slashing` signing-info
     until the validator has lived through a quarter of the
     signed-blocks window, and fails loudly if it misses more than half
     the observed blocks. A validator found already *jailed* is a logged
     warning, not a failure: the launch completes (a valid full-node
     deployment) so the fleet panel — and with it the unjail op, whose
     steps only run once the launch steps are through — becomes
     reachable. A hard error here would block the very op that fixes it.

**Fleet ops on a joined fleet.** Because a join lands in the same fleet
model, the existing operations apply unchanged: restart, top-up, rolling
upgrade (health-gated as usual), relaunch with the double-sign safety
sequence, retarget, teardown, tmkms mode. An **unjail op** (any fleet,
not just joiners) recovers a downtime-jailed validator: the health
monitor surfaces the chain-side `jailed` flag on the fleet card, and the
op gates on the node being back at the chain head (unjailing a lagging
node just re-jails it one window later), broadcasts `MsgUnjail`, and
verifies the validator re-enters the bonded set. Requesting it first
runs a **vote-latency guard** (same 409-confirm pattern as the close
warnings): a validator can be synced and signing yet still doomed — the
origin seals each block ~timeout_commit after the last, so a precommit
must cross sentry→validator and back inside that window. The guard
first reads the validator's `persistent_peers`: peered over a public
endpoint (step 18b), consensus doesn't ride the mesh and the check is
skipped. On a mesh-peered validator it `tailscale ping`s the validator
from its own sentry and warns when 2×RTT exceeds timeout_commit (4×RTT
for a DERP-relayed path, whose latency spikes above its ping floor); observed live: a joiner validator
on a provider that blocked direct tailscale (~400ms DERP RTT) against
1s devnet blocks signed every precommit on time yet landed none,
burning a 1% slash per unjail attempt. The remedy the warning points
at is relaunching the validator onto a closer provider. Signing follows the
operator mode (§3): `generated` → the conductor-held operator key;
external → the wallet signs an amino `MsgUnjail` doc through the same
signing loop as promote-validator (the amino shape is hand-written —
cosmjs ships no slashing converter — with field name `address` per the
SDK's proto annotations, while the broadcast proto-JSON uses
`validator_addr`). The op clears a leftover signed create-validator
gentx row for the same validator index first, so the wallet is served
the unjail doc rather than a replay. Two exceptions: **chain reset
is rejected** in join mode (the chain is not this fleet's to reset; the
right exit is unbond, then teardown), and a **halt-height upgrade** takes
its halt height from the chain's coordination (governance or the origin
operator) rather than the joiner's choice; the launcher only executes it.

**Trust model.** Genesis integrity comes from the spec-pinned sha256, not
the bundle host. Peer strings are self-authenticating: CometBFT's
handshake pins the peer's node ID, so a tampered host in a peer string
fails loudly instead of connecting elsewhere. State-sync light-client
trust (height/hash) is fetched from two bundle RPCs and cross-checked;
ultimately the joiner trusts the bundle issuer to point at the real
chain, which is the same trust they express by staking on it. The joined
validator gets the full sentry-architecture protection from day one: no
public port, `pex = false`, hidden by `private_peer_ids` on its own
sentries.

### tmkms-mode fleets (day-2)

The launcher still never manages the signer machine (non-goal §1); fleet
management makes tmkms fleets operable rather than automatic:

- Only operations that lose the validator's persistent volume change its
  tailnet IP and break the signer's dial target — in practice **relaunch**
  (lease-scoped volume); upgrades keep the IP and need no signer action.
  When the IP does change, the flow re-enters the step-19 `await-signer`
  pause with a regenerated `tmkms.toml` (new tailnet IP), resume on user
  confirmation + successful port probe. The rolling sequencer treats this
  pause as part of that validator's health gate.
- The **double-sign safety window is skipped** in tmkms mode: consensus
  keys never enter the container and tmkms tracks its own last-sign state,
  so container churn cannot double-sign.
- The monitor distinguishes **"awaiting signer"** (node up, blocked on the
  privval connection) from "down" — so a rolling upgrade doesn't misread a
  waiting validator as failed, and the dashboard tells the user exactly
  which signer needs reconnecting.

**Managed local signer (opt-in exception to the non-goal).** When the tmkms
signer runs on the launcher's own machine (a local launcher on Linux, WSL
included), a validator whose signer runs there gets a **manage signer**
action (fleet row and tmkms panel; shown only when a `tmkms start` process
on this machine signs for that validator, or it is already managed, which
shows **release signer** instead). Adopting
finds the running `tmkms start` process (`/proc`: binary, working directory,
`-c` config), installs a systemd user unit `sparkdream-tmkms-<chain-id>-<key>`
running the same binary and config with `Restart=always`, stops the
hand-started process and starts the unit (seconds without signing). Before
anything is stopped it refuses a binary or working directory that is not a
usable path (a replaced binary reads `… (deleted)`, a process the SSH user
cannot inspect shows none) and a user whose systemd would not outlive its
sessions (no logind linger, enabled first where the user may; without it a
user unit stops between the launcher's SSH commands). After the start, a
second tmkms on the same config (a wrapper respawning the hand-started one)
stops the launcher's unit again, so two never sign. `ExecStart` quotes and
escapes its paths; the headscale auth key is redacted from a failed
rejoin's error. The
binding lives in the settings table (`local-signer:<launch>:<key>`), along
with the Tailscale CLI that owns the machine's mesh address (on WSL with
mirrored networking that is the Windows `tailscale.exe`). From then on the
signer pauses act instead of asking:

| Pause | Managed action |
|---|---|
| launch `await-signer` | repoint `addr` to the validator, restart |
| relaunch `await-signer` | repoint to the new tailnet IP, restart |
| node-resize `prepare-signer` / `start-node` | no warning; repoint + restart at the handover |
| headscale relaunch `signer` (no backup) | `tailscale up --login-server … --authkey <home> --force-reauth`, then repoint + restart |
| reset-chain `signer` | rename the state file to `.reset-<time>`, restart (pause skipped only when every fleet validator is managed) |
| resume-signing `await-signer` | repoint if stale, restart |

Each action is followed by the step's normal session probe; any failure
(including a tmkms process outside the unit running the same config, which
would put two signers on one validator) falls back to the guided pause with
the reason appended. Config edits replace one `addr` line and keep a `.bak`;
the state file is never edited. The monitor also runs a watchdog over
managed signers of completed fleets with no active op: a config pointing at
a stale address is repointed at once, and a signer without a privval
session for three consecutive checks is restarted (10 min cooldown).
Disabled with `LOCAL_SIGNER=off`, on Akash, and wherever no systemd user
manager runs. "release signer" only forgets the binding; the unit keeps
running.

**Signer on another machine** (2026-10, the testnet's Raspberry Pi with a
Pico-HSM): "manage signer…" on a tmkms validator whose signer is not on the
launcher's machine asks for an ssh_config alias. The conductor resolves it
from its own `~/.ssh/config` or, on WSL, the Windows user's (a `C:\` key
path read through `/mnt/c`), and `SshSignerHost` does over SSH what
`SystemdSignerHost` does locally (process discovery from `/proc`, config
reads, upload-then-rename writes with a `.bak`, `systemctl`). A tmkms that
already runs as a systemd service is adopted as it is: the binding records
that unit and its scope (`system` units are driven with `sudo -n
systemctl`, so the SSH user needs passwordless sudo), and nothing is
stopped or installed. One tmkms may sign for several chains: repoints edit
only the `[[validator]]` block of this fleet's chain id, and a chain reset
moves aside only the `state_file` of this chain's `[[chain]]` block. A mesh
re-key runs `sudo -n tailscale up …` on that machine.

### Fleet health monitor

Health is produced by a conductor background loop per active fleet, not
computed when the dashboard asks — on-demand probing is slow (serial
provider mTLS calls), rate-limit-prone, and means runway alerts only fire
while someone is watching. Cadence 30–60s per fleet:

- lease state via provider API (mTLS), escrow balance/runway via LCD,
  block height + running version via sentry RPC (`/status`, `/abci_info`),
  HTTP probes for explorer/frontend, tailnet reachability via SSH where
  cheap, and in tmkms mode the privval-connection state ("awaiting signer"
  vs. down).
- results land in a `component_health` table (component, status, detail,
  checked_at); `GET /api/fleet` serves the cache, `WS /api/fleet/events`
  pushes deltas.
- this is also what detects **"lease open but node dead"** (provider
  degraded/zombie) — a state on-chain reconciliation alone can never see —
  and what feeds the double-sign safety and last-peer-path guards above
  with fresh data.

**Incidents and alerts** (`incidents.ts`). After each health pass the
monitor turns readings into incidents in `component_incidents`. A bad
reading opens an unconfirmed incident; three in a row (about two minutes)
confirm it (two for a lease the chain reports closed), and a blip that
recovers first is deleted unseen. `catching-up` is neither an outage nor a
recovery, so a node syncing after a fix keeps its incident open until it
is healthy. On confirmation an `unreachable` component gets one provider
probe (its lease status), which separates the three fixes:

| Reading | Cause | Suggested fix |
|---|---|---|
| lease not active | provider closed the lease | relaunch |
| unreachable, provider lease API down | provider unreachable | relaunch |
| unreachable, service has no ready replica | container not running | force redeploy |
| unreachable, container running | service not answering | restart |
| stalled / jailed / low escrow | as named | restart / unjail / top up |

The fleet card lists open incidents with that fix as a button (it runs
the ordinary fleet action, signatures included) and the latest resolved
ones under "recent outages". Confirmed incidents and their resolution are
sent to the System panel's alert channels: an ntfy topic (`POST
<server>/<topic>`, high priority for an outage) and/or a webhook (JSON).
An ntfy access token (`tk_...`, sent as `Authorization: Bearer`) lets the
launcher post to a self-hosted server that refuses anonymous writes; it is
write-only in the API (the browser sees only `ntfyTokenSet`). A fallback
ntfy topic (`ntfyFallback`, typically a long random one on ntfy.sh, never
sent the token) takes an alert the main server refuses or cannot be
reached for, which is exactly when the alerts server is the outage. The
topic and webhook URL themselves are returned to every session on purpose:
the launcher has no admin tier, and any session (an `OPERATOR_ADDRESSES`
wallet) can already export the launcher's full backup.
The **ntfy component** (`ntfy`, `components/ntfy.ts`, upstream
`binwiederhier/ntfy`) is such a server, for a chain or services fleet. It is
stateless: its users, topic access and the launcher's token are declared in
env (`NTFY_AUTH_USERS/ACCESS/TOKENS`, deny-all by default), generated once
into `secrets/ntfy.json` (the phone password, bcrypt hashes, a `tk_` token)
so every render is the same and a relaunch on another provider keeps every
login; only the 24 h message cache is lost. Its databases live in `/tmp`
(the image has no `/var/cache/ntfy`, and ntfy will not create it). The phone
app logs in as `topology.components.ntfy.user` (default `phone`, read-only
on `topic`, default `sparkdream-alerts`); that login and its password show
in the fleet's accounts panel. Its configure step (after launch, add and
every relaunch) points the launcher's alerts at it, unless they already go
to another server.

The **battle royale component** (`battle`, `components/battle.ts`,
`sparkdreamnft/battle-royale`, versioned by that repo's git tags) is a
browser game for a chain or services fleet: one Node process serving the
game page and its WebSocket server on port 2567, exposed as 80 on its
domain. Plain, it reads no chain and carries no env; the client connects to
the origin that served the page. Its guest profiles and leaderboard are a
SQLite database on a 1 Gi persistent volume at `/app/data` (the image starts
as root only to take ownership of the volume), so they survive updates but
not a relaunch on another provider.

With `battle.web3` (`apps/conductor/src/battle.ts`), players connect Keplr
and the game writes their results to a chain through x/artifact: a soulbound
career token per address, achievement badges for x/rep members (map tokens
are paused from battle-royale v1.0.4 until maps are redesigned) and a match token (held by the game management account) anchoring every
match's full result by hash. The chain is this fleet's or, via
`web3.target`, another fleet's on the launcher (a services fleet must name
one), reached through its `publicEndpoints.api` and `.rpc`, never the mesh.
The game management account is a member of the target chain at PROVISIONAL
or above, exactly as the verifier's member: `web3.account` (a generated
account the launcher signs as) or `web3.wallet` (a key that stays in the
user's wallet; the launcher pauses for its signature, with CLI commands for
a key on another computer). It needs funding for the class burns (10 SPARK
each), the token deposits (0.1 SPARK each, refundable on burn) and the
session's fee budget.

The game never holds that account's key. Its configure steps
(`steps/battle.ts`, after every placement) first have the account create
the game's classes (the list its `/chain-status` publishes, falling back to the four `BR*` ones for an older image; `battleClassList`) — `MsgCreateClass` burns SPARK and is not delegable,
so this is signed by the launcher-held key or by the wallet, once, and
skipped when the classes exist — then grant the game server an x/session
key through `ensureSession` with the `battle` role: `MsgMint` and
`MsgUpdateToken` only, the spec's `session` budget and lifetime, renewed
and rotated like the verifier's, delivered by lease-shell into the game's
data volume at `/app/data/session-key` (handed to the image's `node`
user). The game wraps its mints and updates in `MsgExecSession`, re-reading
the key file before every transaction, and the chain executes them as the
granter and takes the fees from the grant's spend limit. A stolen key can
therefore only mint into the game's classes or edit their tokens, up to the
granter's balance, until the grant is revoked or expires. The chain side of
this is the allowlist in x/session's params, which must list the two
artifact messages (a chain upgrade; `MsgCreateClass` deliberately stays
out).

The SDL env carries the chain identity, `CHAIN_GRANTER` (the account),
`CHAIN_SESSION_KEY_FILE`, `CHAIN_EXPLORER` when the target runs an
explorer, and `PUBLIC_URL` (the game's domain, the base of match token
uris; a domain retarget rewrites it), and nothing secret, so upgrades and
chain resets re-render it. The add dialog takes the account's address, or
the whole `web3` block from the spec editor; `requestAddComponent` resolves
the target fleet and checks the account the way it does the verifier's.
A game already running plain (or on another chain or account) is switched
in place by its **onchain…** dialog (`battle-web3.tsx`, in the resize
dialog's design): a switch turns the records on or off, and on it takes the
chain fleet, the account and the session's lifetime and fee budget.
`GET /api/fleet/:id/:dseq/battle-web3` (`battle-options.ts`) fills it: the
stored settings, the launcher's finished chain fleets with their generated
members (another wallet's fleet is offered once its `sharing.wallets` lists
this one, and then only for a member address from the wallet: its generated
keys stay with its owner; one not shared is listed greyed out), and with `?target=&account=` that account read from the target's
public api (trust level, balance, whether it owns the game's classes yet,
the class fee and token deposit, the chain's session caps), so the dialog
says what will be signed and refuses what the chain would. Applying stores
the new `web3` block (`requestBattleWeb3`, checked as an add checks it, or
`null` for off) and queues a `battle-web3` op that re-renders the SDL,
updates the deployment (one signature, same lease, domain and profile
database), then runs the same classes and session steps; the class step
pauses for the wallet only when classes are missing. A grant left behind
when the records go off lapses at its expiry.

### Fleet bundle (management portability & DR)

Management capability lives in one instance's SQLite (spec, node keys, SSH
keypair, mTLS cert) — without a transfer mechanism, connecting the same
wallet to a *different* launcher shows your own fleet as "unmanaged".
Extending the spec import/export philosophy: an encrypted **fleet bundle**
export (age-encrypted; spec + node keys + SSH keypair + cert + component
records — never consensus keys in tmkms mode, preserving §3 custody) that
any launcher instance can import to take over management.
This is also the disaster-recovery story if launcher state is lost (beyond
litestream in Akash mode): re-import the bundle, the reconciler re-attaches
to the on-chain deployments, the monitor repopulates health. The `finalize`
step's reminder checklist includes "export and stash the fleet bundle".

---

## 6. Provider selection policy engine

Input: bids for a dseq + enriched provider list (Console public API:
`isAudited`, `uptime7d/30d`, attributes, `hostUri`) + already-chosen providers
this launch.

1. **Hard filters**: `isAudited` (if `auditedOnly`), `uptime7d ≥ minUptime7d`,
   `price ≤ maxPriceMultiplier × median(bid prices)`, provider ∉ chosen-set
   when `antiAffinity: strict` (headscale, every validator, every sentry on
   distinct providers — DEPLOYMENT.md requires this), **spec exclusions**:
   `providers.exclude` (fleet-wide) plus `providers.components.<group>.exclude`
   reject any provider whose owner address equals an entry or whose `hostUri`
   hostname contains an entry as a case-insensitive substring (client-side
   only, SDL placement requirements stay empty; unlike anti-affinity these are
   never relaxed, and the re-bid co-location fallback keeps them), and
   **persistent storage support**: when the role's resources declare a
   persistent volume (sentries and validators by default), the provider must
   offer the requested storage class (`beta3`) — checked via provider
   attributes before bidding is even expected, and surfaced in the rejection
   table ("no beta3 persistent storage").
2. **Preference list**: first bid whose provider appears in
   `providers.policy.preference` wins (list order beats price).
3. **Tiebreak**: lowest `price.amount`.
4. **Explainability**: every decision stored as
   `{chosen, rejected: [{provider, reason}]}` and shown in the UI ("cheapest
   of 4 audited bids; 2 rejected: uptime, anti-affinity"). Spec exclusion
   matches are also logged at selection time (so a hostname fragment can be
   confirmed against the provider it actually matched) and appear in the
   rejection table as `excluded by spec (<list>): <entry>`.
5. **Escape hatch**: zero survivors → pause that deployment's row, render the
   rejection table, allow manual override or re-bid (close+recreate).
6. **Hand-picked bid** (`manualBid` on the relaunch request): the lease step
   records every bid on the order (host, price, audited, uptime, and the
   policy's reason for passing it over) on the op row and parks as
   awaiting-user; the fleet panel lists them and `POST
   /api/fleet/:launchId/ops/:opId/bid` names the winner, which is then leased
   whatever steps 1–3 concluded. Rejected bids stay choosable on purpose:
   the reason to pick by hand is usually a cheap provider the price median
   or the uptime floor keeps rejecting. The pick is scoped to the deployment
   it was made for, so a later attempt draws (and re-offers) fresh bids.
   A move made mid-launch runs through the launch's own re-place step
   instead, which has no op row to hold the offers: the request and the bids
   live in `bid_picks` (per launch + component key), the step parks the same
   way, and `POST /api/fleet/:launchId/bid` answers it. The row is dropped
   once that placement lands, so the next re-place is the policy's again.
   Both paths surface in the same fleet-panel picker, and both log the
   policy's reason for rejecting a hand-picked bid when they honor it.
7. **Placement by hand as the rule** (`providers.policy.manualBid: true`, or
   `providers.components.<group>.manualBid` for one group, which overrides the
   fleet-wide setting in either direction): the operator picks every placement
   of those components, without asking per relaunch. The initial launch parks
   too, not just relaunches and re-places — headscale on its own step,
   the node batch (validators, sentries, explorer, frontend, hub) at
   collect-bids, which records the bids for every component still unpicked
   before it parks so the whole fleet is picked in one pass instead of one
   resume per component. Picks are cleared when the lease they were made for
   is signed, so the next placement of the same component asks again.

Anti-affinity defaults to `off` in every profile: bids are judged on price and
the hard filters alone, and nothing stops the whole fleet landing on one
provider. `preferSpread` prefers unused providers but falls back when none are
left; `strict` rejects any already-used provider outright (headscale, every
validator, every sentry on distinct providers, as DEPLOYMENT.md recommends).
Mainnet warns when it is `off`.

---

## 7. Wizard UX (3 steps + progress board)

Aesthetic: reuse the SPARK·DREAM fleet language (each component a ship;
launching the chain launches the armada).

1. **Identity & Token** — chain name (live chain-id preview), network type
   (switches all defaults + shows cost/security implications), base/display
   denom, exponent, min gas price. Advanced accordion: bech32 prefix, chain-id
   suffix.
2. **Accounts & Topology** — initial accounts table (address or "generate"),
   self-delegation; **operator key mode** (generated vs. external addresses —
   external shows one address field per validator and explains the extra
   gentx signatures, §3; any Keplr/Ledger account at any derivation index
   can be used per validator — paste that account's address); validator/sentry
   count steppers with a live
   topology diagram (ships + mesh lines) and per-count cost delta; component
   toggles (explorer/frontend/hub) with domain fields.
3. **Pre-flight review** — full spec summary, editable-in-place advanced
   sections (chain params, provider policy, images, resources, key mode,
   backup creds), cost + escrow total vs. wallet balance, mainnet warnings
   (launcher-on-Akash, softsign, generated operators, missing backup creds).
   Buttons:
   *Export spec* / **Launch fleet**.
4. **Launch board** — one row per component with stage chips
   (`deploying → bidding → provider ✓ (name, price, why) → lease → configuring
   → started → healthy`), global phase indicator, Keplr signature prompts
   surfaced as blocking banners, pause/resume/abort. Key-bundle download gate
   before the first signature.
5. **Fleet dashboard** (post-launch and on every revisit) — the landing view
   whenever the connected wallet owns a fleet (console-air pattern: connect
   wallet → see your deployments). Per component: health chip (lease state,
   block height / HTTP probe), endpoint links, provider + price, escrow
   runway bar, running version, logs viewer (provider WebSocket), and
   actions — top-up, restart, **rolling upgrade** (§5 "Node upgrades"),
   **relaunch**, **close** (per §5 "Component relaunch & close"). Fleet-level: teardown, the post-launch reminder
   checklist, fleet-bundle export/import, and an "unmanaged deployments"
   section for on-chain deployments owned by the wallet that this launcher
   didn't create (close confirms with full dseq/provider/price details —
   it may belong to another launcher instance's fleet; importing that
   instance's bundle upgrades it to managed). Switching Keplr accounts
   switches the whole view to the new owner's fleets (or the wizard if
   there are none).

---

## 8. Backend API sketch

```
POST /api/launches                    create from spec (validate + estimate)
GET  /api/launches/:id                spec + step states
POST /api/launches/:id/start|resume|abort
WS   /api/launches/:id/events         step transitions, logs, decisions

# Keplr signing loop (compute-network txs)
GET  /api/launches/:id/pending-tx     next unsigned tx (proto JSON), if any
POST /api/launches/:id/tx-result      {txHash} → conductor verifies on-chain

# gentx signing loop (NEW-chain offline signatures, external operators §3;
# no broadcast — conductor verifies the signature and embeds the gentx)
GET  /api/launches/:id/pending-gentx  sign doc for the next unsigned gentx
POST /api/launches/:id/gentx-result   {signedTxJson} → verify + collect

# fleet ops — owner always derived from the auth session (never a query
# param); SSH-mutating actions (restart, relaunch prep) require session
# owner == fleet owner in every mode, local included
GET  /api/fleet                       fleets + per-component health (served
                                      from the monitor's cache), lease
                                      status, runway; unmanaged deployments
POST /api/fleet/:dseq/actions         top-up (returns unsigned tx), restart,
                                      upgrade, close, relaunch — close and
                                      relaunch enqueue into the same
                                      pending-tx signing loop
WS   /api/fleet/events                health/runway deltas pushed from the
                                      monitor loop (dashboard renders cache,
                                      never probes on demand)
WS   /api/fleet/:dseq/logs

# fleet bundle (management portability / DR)
GET  /api/fleet/:fleetId/bundle       encrypted export: spec + node keys +
                                      SSH keypair + cert
POST /api/fleet/import                import bundle → this instance can
                                      manage the fleet

# third-party join (§5 "Public peering & the join bundle"; public info,
# computed live from lease status). Genesis download for joiners is the
# existing GET /api/launches/:id/genesis (also on any sentry RPC /genesis)
GET  /api/fleet/:launchId/join-bundle chainId, token, image tag, genesis
                                      URL + canonical sha256, sentry peer
                                      strings, state-sync RPCs
POST /api/join-prefill                bundle JSON → spec draft + notes +
                                      checkSpec issues (editor helper)
GET  /api/fleet/:launchId/join-spec   the same draft built on THIS fleet's
                                      own spec: expand your own chain

# auth (Akash mode)
POST /api/auth/nonce ; POST /api/auth/verify   (signArbitrary, allowlist)
```

The signing loop is generic: any step needing a signature enqueues a
`pending-tx`; the UI shows a "Sign in Keplr" banner; conductor resumes when
the tx is confirmed. If the browser disconnects mid-launch, the launch simply
pauses at the next signature; SSH-phase work continues unattended.

---

## 9. Repo & tech stack

Repo layout (github.com/sparkdream/launcher):

```
launcher/
  packages/launch-spec/      zod schema + defaults profiles + types
  packages/akash-tx/         isomorphic msg conversion + signing registry
                             (shared by conductor CLI signer and browser)
  apps/web/                  Next.js 15 + React 19, static export (matches
                             sparkdream-ui / gallery stack; no Next server —
                             the conductor serves apps/web/out). Keplr via
                             direct window.keplr (decided).
  apps/conductor/            Node 22 + Fastify + better-sqlite3 + ssh2
  vendor/sparkdream-deploy/  synced copy of deploy/config templates + SDLs
                             (script to re-sync from the chain repo)
  Dockerfile                 multi-stage: web build → conductor + static +
                             sparkdreamd binary + envsubst
  deploy.yaml                SDL for launcher-on-Akash (PVC + litestream)
```

Key dependencies / reuse from console-air (per exploration of that repo):

- `@akashnetwork/chain-sdk` — SDL→manifest (`generateManifest`,
  `generateManifestVersion`, `manifestToSortedJSON`), `certificateManager`,
  proto msg types (`MsgCreateDeployment` v1beta4, `MsgCreateLease` v1beta5,
  cert v1, escrow-v1 `MsgAccountDeposit`). Console-air pins
  `1.0.0-alpha.38` — an alpha; pin hard, expect churn between versions.
- Ported plain-TS code: `TransactionMessageData.ts`,
  `utils/deploymentData/v1beta3.ts` (filename is legacy — it uses v1beta4
  types; SDL parse, dseq from latest block, deposit calc), provider-proxy
  request/response shapes, bid/lease query shapes (7s poll, ~5.5-min budget),
  lease-status URI extraction.
- **Provider API access: direct mTLS from the conductor**, not console-air's
  path. Console-air routes manifest PUTs through Akash's *hosted* provider
  proxy (`console.akash.network/provider-proxy-*`), which terminates mTLS —
  the cert+key transit a third-party service. Our conductor is Node, so it
  PUTs `{hostUri}/deployment/{dseq}/manifest` directly with an https agent
  holding the cert/key. Simpler, no third-party trust, consistent with the
  self-custody model. Keep console-air's retry semantics (3 attempts, 5s
  pre-send delay, retry on "no lease").
- Console public API for enriched provider list (`isAudited`, uptime).
- `ssh2` for orchestration; `js-yaml` for SDL templating; `cloudflare` SDK
  for optional DNS automation.

Note: console-air has **no** auto-provider-selection or server-side signing —
policy engine (§6) and the pending-tx signing loop (§8) are ours.

---

## 10. Open source & licensing

The launcher is **open source**, like the chain and chain frontend
(repo: https://github.com/sparkdream/launcher).

- **License: Apache 2.0** — matches console-air (whose code we port:
  `TransactionMessageData.ts`, deployment-data utils, provider-proxy service)
  and the Cosmos/Akash ecosystem norm. Keep a `NOTICE` file crediting the
  console-air-derived portions.
- **Why open**: trust is the product — the tool generates consensus keys and
  mnemonics and holds SSH access to chain nodes; key-handling code must be
  inspectable. It also has an audience beyond SparkDream (most of the launcher
  is chain-agnostic; the SparkDream-specific parts are the vendored templates
  and binary, a future pluggable "chain profile"), making it a candidate for
  Akash community funding and external contributions. Security-critical paths
  (secret encryption, wallet auth, SSH orchestration) benefit from outside
  eyes.
- **Repo hygiene**: `SECURITY.md` from day one; README disclaimer
  ("pre-1.0, built for SparkDream first") to manage support expectations;
  all example `launch.yaml` files use placeholder credentials; no secrets in
  code — they live only in spec values, env vars, and the local SQLite state.

## 11. Milestones

**M1 — Conductor core (no UI, no Akash).** launch-spec package + profiles;
keygen/genesis/config rendering (Phase A) against the vendored templates;
state machine + SQLite checkpointing; golden tests: spec → deterministic
genesis/configs for 1×1 and 2×2 topologies; `validate-genesis` green.

**M2 — Akash lifecycle, headless.** cert, deployment, bid polling, policy
engine (unit-tested against recorded bid/provider fixtures), lease, manifest,
lease status. Signing via a temporary CLI signer (mnemonic env var) so M2 is
testable end-to-end on devnet without the UI. Deploy a single hub container
via spec as the smoke test. **Early M2 spike: batched multi-deployment tx**
(§5 step 12) — no console-air precedent; verify gas behavior and settle on
batch-vs-chunked before the UI signing loop is built on it.

**M3 — SSH orchestration + chain start.** ssh2 orchestrator, Phases C/E/F
against a real devnet launch (1 validator, 1 sentry). Exercises the SSH-based
tunnel rewiring (step 18), validator peer patching (step 18b), and SSH chain
start + SDL-update persistence (steps 20/20b). Coordinate with the chain repo
on the entrypoint improvements in §12.1–.2 — landing them before M3 removes
the ad-hoc rewiring entirely.

**M4 — Web UI + Keplr.** wizard, pending-tx signing loop, progress board,
wallet auth. Replace CLI signer. First full browser-driven devnet launch.

**M5 — Fleet dashboard + day-2 ops.** wallet-scoped dashboard (connect →
your fleet, account-switch aware, on-chain reconciliation + unmanaged
section); background health monitor + `WS /api/fleet/events`; logs, top-up;
per-component close and relaunch with the double-sign safety sequence and
pre-action guards (§5 "Component relaunch & close"); rolling node upgrades
with health-gated sequencing and tmkms-aware pauses (§5 "Node upgrades",
"tmkms-mode fleets"); fleet bundle export/import; escrow runway alerts.
The coordinated halt-height upgrade flow may slip to M7 if M5 runs long.

**M6 — Launcher-on-Akash + mainnet hardening.** litestream state
replication, secret encryption at rest, allowlist auth, mainnet warnings;
**external-operator gentx flow** (§3/§5 step 3b: browser/hardware-wallet
gentx signing — verify the amino-mode path against a real Ledger before
calling it done); publish image + SDL.

**M7 — Polish.** fleet-visual launch board, spec import/export, preference
list management UI, guided tmkms signer setup (§5 step 19 panel; a plain
stanza-display pause ships earlier with M3's tmkms checkpoint).

**M8 — Third-party join** (§5 "Public peering & the join bundle", "Join
mode") — implemented 2026-07-14 (all three stages; the promote-validator
external-operator path reuses the gentx signing loop and awaits its
live-chain Ledger proof, like M6's gentx flow did).
Three independently shippable stages: **(1) joinable origin**:
`advertise-peers` external_address rendering, join-bundle + genesis
endpoints, dashboard download; this alone unblocks manual joiners
following the chain repo's DEPLOYMENT.md/state-sync.md path. **(2) join
mode**: spec `join` block, validate-spec complement rules,
fetch-genesis, state-sync boot, sentry-first start gating, ending at a
sovereign synced sentry/full-node set. **(3) promote-validator**:
await-funds pause, create-validator via both operator modes (verify the
amino/Ledger path on a live chain like M6 does for gentxs), bonded
verification.

**M9 — Per-launch chain assets** (§13) — implemented 2026-07-17. The spec's
`images.sparkdreamd` version drives which binary and deploy data a launch
uses: registry-extracted binary + shallow-cloned deploy data, cached under
`/app/data`, baked assets as the offline fallback. Consistent chain-repo
tags (§12 "Remaining chain-repo dependencies") make resolution automatic;
without one, the launch panel prompts for the commit to pair with the
image.

---

## 12. Open questions — resolved 2026-07-04 (verified against chain repo &
console-air sources)

1. **WAIT_FOR_CONFIG release contract** — RESOLVED. One-shot env check in
   `entrypoint_ssh.sh`: sshd + tailscale start first, then
   `exec tail -f /dev/null`. Chain start = SSH in and run `sparkdreamd start`
   (no signature). But an SSH-started node is unsupervised — container
   restart re-hits the gate and the node stays down. Hence step 20b (SDL
   update after first blocks). **Chain-repo ask**: entrypoint touch-file gate
   (e.g. start when `/root/.sparkdream/.start` appears) would make SSH start
   durable with zero extra signatures.
2. **Tunnel retargeting** — RESOLVED. Tunnels are created once at boot from
   `TS_TUNNEL_n` env; no runtime re-read. Rewiring = SSH ad-hoc socat
   replacement (step 18), persisted by the step-20b SDL update. **Chain-repo
   ask**: entrypoint reads tunnel specs from a re-readable file so rewiring
   survives restarts without an SDL update.
3. **Validator→sentry dialing** — RESOLVED. Validators dial sentries at
   tailnet IPs directly (`SENTRY_HOST=100.64.x.x`); sentries dial validators
   via the local socat tunnel (`127.0.0.1:16656+v`). Consequence: validator
   `persistent_peers` cannot be pre-rendered in Phase A (tailnet IPs unknown)
   → step 18b patches it in Phase E. Sentry side pre-renders fully.
4. **Genesis param application** — RESOLVED. Overlay the vendored per-network
   reference genesis, then apply `chainParams` overrides directly onto
   genesis JSON (no Python dependency). The gentx-hash guard in
   `regenerate-network-genesis.py` only protects committed genesis artifacts;
   irrelevant for freshly generated gentxs.
5. **Explorer/frontend chain wiring** — RESOLVED, image work landed. The
   explorer image (`sparkdream-explorer`) seds
   `NODE_API_ENDPOINT`/`NODE_RPC_ENDPOINT` env over the baked chain config at
   startup and joins the tailnet (socat tunnels to sentry-0's 1317/26657,
   nginx proxying same-origin `/api` + `/rpc` — no CORS, no public LCD
   needed). The frontend image (`sparkdream-ui`) reads its whole chain config
   (CHAIN_ID, LCD_ENDPOINT, RPC_ENDPOINT, denoms, prefix) from runtime env
   via `/api/config` + a server-side LCD proxy; it needs the public
   `topology.publicEndpoints` api/rpc domains, which sentry-0 serves through
   accept-domain ingress (the shape proven on the manual testnet). Both
   deploy in the step-12 batch; the explorer's tunnel IPs are baked by
   step 20b's SDL update; step 21 health-checks all four domains.
6. **Faucet component** — RESOLVED by cutting it: no faucet image exists in
   the chain repo (the only faucet code is the explorer UI page calling the
   external `faucet.ping.pub`), and a faucet is out of scope for the
   launcher. Users who need one can allocate a dedicated initial account and
   run any standard Cosmos faucet against a sentry RPC.
7. **Fee denom check** — RESOLVED: the chain repo's SDLs price in `uact`
   (not `uakt`, and distinct from the chain's own `uspark.*` denom). SDL
   renderer takes the pricing denom from the `infra.akashNetwork` profile.

### Remaining chain-repo dependencies

Tracked asks, ordered by which milestone they block:
- ~~Explorer/frontend env-templated chain config~~ — DONE (see §12.5); the
  launcher deploys both components.
- Entrypoint touch-file start gate + file-based tunnel specs (nice-to-have
  before M3; removes step 20b's extra signature and step 18's fragility).
- Tag chain releases consistently (smooths M9, no longer blocks it):
  image tags currently run ahead of git tags (v1.0.26 images exist while
  the repo's newest tag is v1.0.25). A matching `vX` git tag on the
  commit a release's deploy data came from makes M9's asset resolution
  fully automatic; without one, the launch panel falls back to prompting
  the user for the commit to pair with the image (§13).

---

## 13. Per-launch chain assets (M9) — implemented 2026-07-17

One launcher build currently serves one chain version: the `sparkdreamd`
binary is baked in from the chain image at Docker build time, the deploy
data (reference genesis, config templates, SDLs) is vendored at sync time,
and validate-spec's minimum-image floor is the vendored version
(`vendor-info.ts`). Targeting an older or newer chain means rebuilding the
launcher (README "Building for a specific chain version"). M9 removes that
coupling: the version the spec names in `images.sparkdreamd` drives which
binary and deploy data the launch uses, fetched on demand.

**Explicit non-goal: building `sparkdreamd` from source at runtime.** A
source build needs a Go toolchain in the image (~1.5GB), a full Cosmos SDK
module download per version, and more CPU/RAM than the launcher's own
deployment profile carries; it executes repo-controlled build scripts inside
the process that holds key custody; and the result is not guaranteed
byte-identical to what the fleet nodes boot (ldflags, wasmvm libs, base
image). The published chain image is the canonical build: for any version a
spec can name, validate-spec already requires that image to exist on Docker
Hub, so the launcher extracts the binary from it instead.

### New step 0 — `prepare-chain-assets` (Phase A, after `validate-spec`)

Resolves the spec's `images.sparkdreamd` into a local assets context. The
cache is keyed by the full image tag (sanitized as a directory name) under
`/app/data/chain-assets/<tag>/`; release tags matching the `vX` semver
scheme are the special case that also supports automatic fetch, since only
they have a chain-repo git tag to clone:

1. **Binary — registry extraction.** Pull the chain image's layers straight
   from the registry API (anonymous Docker Hub token, linux/amd64 manifest),
   scan newest layer first for `usr/local/bin/sparkdreamd` (honoring
   whiteouts), and stream it to `<version>/sparkdreamd`. Bit-identical to
   the binary the fleet nodes run, ~240MB transfer once per version.
   Record the resolved manifest digest in the launch row (tags are mutable;
   the digest is the audit trail) and reuse the cache on digest match.
2. **Deploy data — shallow clone at a resolved ref.** A clone of the
   chain repo at the resolved commit, then the same extraction
   `sync-vendor.sh` performs, into the cache entry. The clone source is
   `SPARKDREAM_CHAIN_REPO` (the env `sync-vendor.sh` already honors): a
   URL or a local path (git clones from both), defaulting to the
   SparkDream repo. Fetch sources (repo location, registry namespace) are
   operator env config, **never spec fields**: in Akash mode the spec is
   user input, and a spec-controlled source would feed untrusted templates
   and reference genesis into genesis generation.

   Ref resolution: a git tag matching the image's `vX` version, when it
   exists, resolves automatically. When it does not (untagged release,
   dev image, a repo whose tags lag its images), the launch panel prompts
   instead of failing: it proposes the repo's current HEAD (showing the
   commit and whether `deploy/config` changed since the newest tag) and
   accepts an explicit commit hash. The chosen commit is written into the
   spec as an optional pin (`images.chainRepoCommit`, hex-validated, only
   selecting a commit within the operator-configured repo, so it stays
   outside the source-injection concern above), which keeps step 0
   non-interactive and the launch reproducible: resume and relaunch use
   the recorded commit, not whatever HEAD moved to. A spec may also set
   the pin up front to skip the prompt entirely. Mismatched deploy data
   and binary (HEAD data against an older image) is the user's informed
   choice; the prompt says so, and the commit lands in the launch row's
   audit trail either way.

Both substeps are idempotent (download to a temp path, atomic rename, cache
hit checked first) so resume never re-fetches, and the step reports
progress like any other (the UI gains a "fetching chain vX" stage before
deployment ops). Cache pruning is automatic: keep the three most recently
used versions (recency of use, not version order: a user pinned to an older
chain must not have their working binary evicted by newer fetches), and
never evict a version referenced by a launch in a non-terminal state.
Eviction is always recoverable (step 0 re-fetches on the next launch), so
pruning can degrade only to a re-download, never to a broken launch.

### Plumbing

`exec.ts` resolves the binary once from `SPARKDREAMD_BIN`; `vendor.ts`
resolves one global vendor dir from `SPARKDREAM_VENDOR_DIR`. Both become
per-launch: the engine threads an assets context `{ binPath, vendorDir }`
(resolved by step 0) through genesis build, config rendering, and SDL
rendering. Env overrides keep top precedence (tests, local dev), and the
baked-in binary + `vendor/` remain the context when fetching is off.

### Modes, fallback, and floor semantics

`CHAIN_ASSET_MODE` selects the behavior, defaulting to offline:

- **`baked` (default)** — offline: the conductor makes no asset-related
  network calls at all, validate-spec's Docker Hub probe included. The
  release manifest (below) replaces the probe's job for chain images —
  known versions validate authoritatively with zero packets, and a version
  the manifest doesn't know escalates to the user (typo, or a release
  newer than this launcher build) instead of proceeding. Custom image
  overrides go unprobed in this mode — the informed tradeoff the offline
  toggle expresses. Assets resolve from the baked binary +
  `vendor/` (when the
  spec's version matches `vendor-info.ts`) or from a pre-seeded cache
  entry: airgapped operators can place `sparkdreamd` + vendor data under
  `/app/data/chain-assets/<version>/` by hand (or from a local repo via a
  seeding command) to serve several versions with zero downloads. A spec
  naming a version satisfied by neither fails validation with a clear
  error naming both escape hatches (rebuild for that version, or seed the
  cache); the static floor from `vendor-info.ts` applies to the baked
  assets exactly as today. This keeps the local/airgapped mainnet path
  (§2 security model) free of runtime fetches by construction, not by
  configuration discipline.
- **`fetch`** — step 0 downloads missing assets as described above. The
  static floor check is replaced by an availability check folded into
  validate-spec's existing Docker Hub probe: the image must exist; deploy
  data then resolves via the matching git tag when present, else the
  spec's `images.chainRepoCommit` pin, else the launch-panel prompt (HEAD
  proposed, explicit commit accepted): a missing tag is never a hard
  failure. When tag and image do match, genesis-format compatibility
  holds by construction (binary, reference genesis, and node image all
  come from the same release); a prompted or pinned commit is the user's
  informed pairing instead. Cache and baked assets are still preferred;
  the network is only touched for versions not already local.

### The release manifest and the mode toggle

A generated, checked-in manifest of known chain releases
(`packages/launch-spec/src/releases.ts`, regenerated by
`pnpm sync-releases` — the launcher's counterpart to the chain repo's
`prepare-release.sh`, run as one added line on the release checklist)
records per release: version, the chain-repo commit its deploy data came
from, and the published image names with their registry manifest digests.
It layers ON TOP of the resolution ladder — a manifest miss means
"unknown, escalate", never "invalid", because a launcher build only knows
releases up to its last sync:

- **Offline validation**: baked mode checks chain-image versions against
  the manifest with no network; unknown versions fail validation with the
  known-version list and the remediations (sync + rebuild, seed, pin, or
  switch to online mode).
- **Commit resolution without tags**: fetch mode resolves deploy data
  from the manifest commit first (`via: release`), before the git-tag /
  pin / prompt ladder. Release discovery keys off the chain repo's
  "Bump deploy images to vX" release-commit convention (enforced by its
  prepare-release script), so git-tag lag can never reintroduce the
  v1.0.25/v1.0.26 drift.
- **Digest pinning**: when the manifest records a digest for the image,
  fetch mode verifies the registry's manifest digest against it before
  trusting the download — a moved tag is a hard, explainable error, not a
  silent swap.

**Mode is a user-facing toggle, operator-lockable.** The UI exposes
Offline/Online (baked/fetch), persisted server-side (`POST
/api/chain-assets/mode`, stored in the state db). When the operator sets
`CHAIN_ASSET_MODE` in the environment it is authoritative and the toggle
renders locked — an airgapped or mainnet launcher's offline guarantee is
enforced by deployment config, not one browser click away.

### Surfacing: UI, seeding tooling, docs

Offline mode only works if an operator can discover what their launcher can
launch and how to extend it, so M9 ships these alongside the mechanics:

- **Asset visibility in the UI.** The conductor exposes
  `GET /api/chain-assets`: the active mode, the baked version, and the
  cached versions with digests and last-use times. The spec editor shows
  the launchable versions next to the image field, and a spec naming an
  unavailable version in `baked` mode gets a validation message with the
  concrete remediation, not just "version unavailable": the seeding
  command to run, or the version string that would work now.
- **A seeding command, not hand-placed files.** `pnpm seed-chain-assets
  <image-tag> [--chain-repo <path|url>] [--out <dir>]`: resolves the
  binary (from a reachable registry, or a local chain image via a
  path/tar) and the deploy data (repo clone at the matching git tag, or
  for dev builds the working tree as-is, `sync-vendor.sh` style, with the
  commit hash and a dirty flag recorded in place of a clean tag), writing
  a complete cache entry, or with `--out` a portable directory to copy
  onto an airgapped launcher's data volume. The manual layout stays
  documented as the contract the command fulfills, but no operator
  instruction should require assembling it by hand.
- **Dev versions ride the commit prompt or the seeder.** A non-semver
  image tag (a locally built `dev-<sha>` push) has no git tag, so it
  resolves like any tagless version: the commit prompt (or an
  `images.chainRepoCommit` pin) covers any commit reachable in the
  configured repo, and `seed-chain-assets` covers the rest — dirty or
  unpushed working trees, and airgapped launchers. The workflow is push
  the dev image (the fleet nodes need it pullable anyway), pin or prompt
  the commit (or seed from the working tree), launch. The semver floor
  check already skips non-semver tags today; dev users are on their own
  recognizance for genesis compatibility, which pairing the image with
  the commit it was built from gives them by construction.
- **Docs land with the feature.** README gains an "Offline mode and
  pre-seeding" section (mode table, seeding walkthrough for the airgapped
  mainnet path, cache layout reference), and the §2 security-model
  recommendation for local mainnet launchers is updated to point at
  `baked` mode explicitly. The existing "Building for a specific chain
  version" recipe stays as the zero-runtime-config alternative.

### Failure modes

Registry rate limits (anonymous pulls are limited per IP: surface a
retryable step error, never partial-cache), disk pressure (~240MB per
cached version, pruned), a pinned commit that no longer exists in the
configured repo (fail at validate-spec naming the pin, never silently
substitute HEAD), and offline launchers (step 0 skips instantly when the
cache or baked assets already satisfy the spec).
