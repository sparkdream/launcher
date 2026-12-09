import { sha256 } from "@cosmjs/crypto";
import { toBech32 } from "@cosmjs/encoding";
import { accountNames, deriveDreamDenom, type LaunchSpec } from "@sparkdream/launch-spec";

/**
 * Cosmos SDK decimal string: 18 fractional digits. Pads the number's exact
 * short decimal form instead of toFixed(18), which leaks float noise
 * (0.05 → "0.050000000000000003").
 */
function dec(n: number): string {
  const s = String(n);
  if (s.includes("e") || s.includes("E")) throw new Error(`rate ${s} out of supported range`);
  const [whole, frac = ""] = s.split(".");
  if (frac.length > 18) throw new Error(`rate ${s} has more than 18 decimals`);
  return `${whole}.${frac.padEnd(18, "0")}`;
}

type Json = Record<string, any>;

/**
 * Deep-fill: keys the reference genesis predates fall back to the init
 * skeleton's values — the defaults of the very binary that will validate
 * them. The reference wins wherever it says anything (arrays and scalars
 * replace outright); only genuinely missing object keys are filled. Without
 * this, a binary that grew a module param after the reference genesis was
 * cut sees it as nil and refuses the genesis at gentx/validate time
 * (observed: x/rep self_assigned_* params, sparkdreamd v1.0.25).
 */
function fillDefaults(value: any, defaults: any): any {
  if (
    value === null || defaults === null ||
    typeof value !== "object" || typeof defaults !== "object" ||
    Array.isArray(value) || Array.isArray(defaults)
  ) {
    return value;
  }
  const out: Json = { ...value };
  for (const [key, def] of Object.entries(defaults)) {
    out[key] = key in out ? fillDefaults(out[key], def) : def;
  }
  return out;
}

/**
 * Overlay the vendored per-network reference genesis (chain repo
 * deploy/config/network/<type>/genesis.json) onto the freshly-init'd
 * genesis, so a launched chain starts from the same module parameters and
 * bootstrap state (identity, denom metadata, forum categories, rep tags,
 * seeded members, the genesis season) as the reference network.
 *
 * The launcher stays the owner of what it constructs itself: gentxs
 * (genutil), accounts and balances (auth.accounts, bank balances/supply),
 * and the distribution fee pool — the reference community pool is backed by
 * a module-account balance in the reference bank state, so copying one
 * without the other fails InitGenesis.
 *
 * Reference denoms are rewritten to the spec's wherever they appear,
 * including embedded inside strings (commons proposal_fee is "5000000<denom>").
 */
export function applyReferenceGenesis(genesis: Json, reference: Json, spec: LaunchSpec): Json {
  const refApp = reference.app_state as Json;
  const app = genesis.app_state as Json;

  const refBond = refApp.staking?.params?.bond_denom as string | undefined;
  if (!refBond) throw new Error("reference genesis has no staking bond denom");
  const refDream = refApp.identity?.identity?.dream_denom as string | undefined;
  const bondDenom = spec.token.bondDenom ?? spec.token.baseDenom;
  const dreamDenom = deriveDreamDenom(spec.token);
  if (!dreamDenom) {
    throw new Error(
      `cannot derive a dream denom from bond denom "${bondDenom}" — set token.dreamDenom`,
    );
  }

  const substituteDenoms = <T>(value: T): T => {
    let s = JSON.stringify(value);
    s = s.split(refBond).join(bondDenom);
    if (refDream) s = s.split(refDream).join(dreamDenom);
    return JSON.parse(s) as T;
  };

  // Addresses the spec names outright. Generated accounts get fresh keys and
  // can never collide with the reference's, so an explicit address is the
  // only way a launch legitimately reuses one — which is what distinguishes a
  // relaunch of the reference network from a new chain inheriting its state.
  const explicitAddresses = new Set(
    spec.accounts.initial.map((a) => a.address).filter((a): a is string => Boolean(a)),
  );

  for (const [module, refState] of Object.entries(refApp)) {
    if (module === "genutil") continue;
    // a module the binary no longer ships (x/crisis left with sdk 0.53):
    // its state is dead weight the running chain can never read
    if (!(module in app)) continue;
    const overlaid = fillDefaults(substituteDenoms(refState), app[module]) as Json;
    if (module === "auth") overlaid.accounts = app.auth?.accounts ?? [];
    if (module === "bank") {
      overlaid.balances = app.bank?.balances ?? [];
      overlaid.supply = app.bank?.supply ?? [];
    }
    if (module === "distribution" && app.distribution?.fee_pool) {
      overlaid.fee_pool = app.distribution.fee_pool;
    }
    // The reference network's seeded content is written by one of its own
    // accounts: testnet's welcome post is authored by a founder address and
    // its body names sparkdream-test-1. On a NEW chain that is a post by an
    // account which does not exist, telling readers about a chain they are not
    // on — so it goes. On a relaunch of the reference network itself the same
    // post is correct and wanted, and the spec proves that case by carrying
    // the author's address explicitly (a generated key can never match one).
    // Keep exactly the posts whose author survives; post_count is a next-id
    // counter, so the reference's value stays valid either way.
    if (module === "blog") {
      const refPosts = (overlaid.posts ?? []) as Json[];
      const kept = refPosts.filter(
        (post) => typeof post.creator === "string" && explicitAddresses.has(post.creator),
      );
      if (kept.length !== refPosts.length) {
        // Replies and reactions are keyed to post ids, so they go with the
        // posts rather than being filtered separately. post_count is a
        // next-id counter: the reference's value stays valid while any post
        // survives, and resets to the skeleton's when none do.
        overlaid.posts = kept;
        overlaid.replies = app.blog?.replies ?? [];
        overlaid.reply_count = app.blog?.reply_count ?? "1";
        overlaid.reactions = app.blog?.reactions ?? [];
        overlaid.reaction_counts = app.blog?.reaction_counts ?? [];
        if (kept.length === 0) overlaid.post_count = app.blog?.post_count ?? "1";
      }
    }
    app[module] = overlaid;
  }

  // Membership is spec-driven (accounts[].member, applyGenesisMembers) —
  // the reference network's seeded members don't carry over. Neither do its
  // founding members: they name the reference network's own addresses, which
  // a launched chain never has, and x/commons treats a non-empty
  // founding_members as an override of the image's compiled-in founders. Left
  // in place it would bootstrap governance around accounts that do not exist,
  // and BootstrapGovernance logs "No founding member accounts found in
  // genesis!" and returns — a chain that starts fine and has no councils, with
  // no way to create one. applyFoundingMembers refills this from the spec's
  // council accounts; leaving it empty is what selects the compiled-in
  // fallback that validateSpec's no-council branch assumes.
  if (app.rep) app.rep.member_map = [];
  if (app.season) app.season.member_profile_map = [];
  if (app.commons) app.commons.founding_members = [];

  // Token display naming follows the spec like the base denoms do. The
  // metadata keeps the reference's lowercase convention (display "spark");
  // identity keeps its display symbols uppercase. Identity display names
  // ("Sparkdream Test Spark") only change when the symbol does — there is
  // nothing to derive the reference's phrasing from.
  const tokens = [
    { base: bondDenom, symbol: spec.token.displayDenom, identityKey: "bond" },
    { base: dreamDenom, symbol: spec.token.dreamDisplayDenom, identityKey: "dream" },
  ];
  for (const { base, symbol, identityKey } of tokens) {
    const display = symbol.toLowerCase();
    const meta = (app.bank?.denom_metadata ?? []).find((m: Json) => m.base === base);
    if (meta) {
      meta.display = display;
      meta.name = display;
      meta.symbol = display;
      meta.denom_units = [
        { denom: base, exponent: 0 },
        { denom: display, exponent: spec.token.exponent },
      ];
    }
    const identity = app.identity?.identity as Json | undefined;
    if (identity) {
      if (identity[`${identityKey}_display_symbol`] !== symbol) {
        identity[`${identityKey}_display_name`] = symbol.charAt(0) + display.slice(1);
      }
      identity[`${identityKey}_display_symbol`] = symbol;
      identity[`${identityKey}_display_decimals`] = spec.token.exponent;
    }
  }

  if (reference.consensus?.params && genesis.consensus) {
    genesis.consensus.params = substituteDenoms(reference.consensus.params);
  }
  return genesis;
}

/**
 * Seed genesis membership from spec accounts with a `member` entry. Each
 * becomes an active x/rep member at the requested trust level (default
 * core), with dream balance and invitation credits defaulting to the
 * reference network's seed for a member of that level (personal history
 * zeroed), plus an x/season profile. Profile cosmetics (username, display
 * name, achievements) are seeded only when the spec spells them out, and the
 * username only on a chain whose season profile still has one (from v1.1.3 a
 * member's handle is their x/name primary name, claimed on chain) —
 * otherwise they stay blank to claim on-chain (account names would collide
 * with x/name blocked_names: "treasury", "gov", ...). Runs after
 * applyReferenceGenesis; idempotent because that overlay resets the member
 * lists.
 */
/**
 * Whether this chain's x/season profile has a username. The field was
 * removed in v1.1.3 (the handle is the x/name primary name), and a genesis
 * that still carries it is refused: `unknown field "username"`. Read from
 * the reference genesis, which every release seeds with founder profiles.
 */
export function hasSeasonUsername(reference: Json): boolean {
  const profiles = (reference.app_state?.season?.member_profile_map ?? []) as Json[];
  return profiles.some((p) => Object.prototype.hasOwnProperty.call(p, "username"));
}

/**
 * The short name a reference profile goes by: its season username where the
 * chain has one, else its display name when that reads as one ("Valya" →
 * "valya", "King of Bitchain" → "king-of-bitchain").
 */
export function profileHandle(profile: Json | undefined): string {
  if (!profile) return "";
  if (profile.username) return profile.username as string;
  const lower = String(profile.display_name ?? "").trim().toLowerCase().replace(/\s+/g, "-");
  return /^[a-z][a-z0-9-]{0,31}$/.test(lower) ? lower : "";
}

/**
 * Refuse a spec that seeds a season username on a chain that has none. The
 * genesis would build without it, and the member would start with no handle
 * while the spec says otherwise. Checked wherever a genesis is about to be
 * built (a launch, a chain reset), never on a running fleet: one launched
 * before v1.1.3 and upgraded in place keeps the field in its stored spec.
 */
export function assertNoSeasonUsername(
  spec: LaunchSpec,
  reference: Json,
  versionLabel?: string,
): void {
  if (spec.join || hasSeasonUsername(reference)) return;
  const named = spec.accounts.initial
    .map((acct, i) => ({ acct, i }))
    .filter(({ acct }) => typeof acct.member === "object" && Boolean(acct.member.username));
  if (named.length === 0) return;
  const chain = versionLabel ? `chain ${versionLabel}` : "this chain version";
  throw new Error(
    `member.username is set on ${named.map(({ acct, i }) => `accounts.initial[${i}] (${acct.name})`).join(", ")}, ` +
      `but ${chain} has no season username: a member's handle is their x/name primary name. ` +
      "Fix: use member.names instead (x/name names, the first one primary), or leave it out and register a name on chain after launch.",
  );
}

type NamedAccount = { acct: LaunchSpec["accounts"]["initial"][number]; i: number; names: string[] };

/** Every account the spec gives x/name names, council or not. */
function namedAccounts(spec: LaunchSpec): NamedAccount[] {
  return spec.accounts.initial
    .map((acct, i) => ({ acct, i, names: accountNames(acct) }))
    .filter((m) => m.names.length > 0);
}

/**
 * Check every account's names against the x/name params this chain starts
 * with. Genesis import writes a member's name records as they come: the
 * length limits, the blocked list and the per-address cap are only applied
 * to a registration, so a name seeded past them would exist on a chain that
 * refuses it to everyone else. A council account's names go through the
 * chain's own claim, which does apply the rules but only logs a warning when
 * one fails, after launch. Checked wherever a genesis is about to be built.
 */
export function assertMemberNames(spec: LaunchSpec, reference: Json, versionLabel?: string): void {
  const named = namedAccounts(spec);
  if (spec.join || named.length === 0) return;
  const params = (reference.app_state?.name?.params ?? {}) as Json;
  const min = Number(params.min_name_length ?? 0);
  const max = Number(params.max_name_length ?? 0);
  const perAddress = Number(params.max_names_per_address ?? 0);
  const blocked = new Set(
    ((params.blocked_names ?? []) as string[]).map((b) => String(b).trim().toLowerCase()),
  );
  const problems: string[] = [];
  for (const { acct, i, names } of named) {
    const where = `accounts.initial[${i}] (${acct.name})`;
    if (perAddress > 0 && names.length > perAddress) {
      problems.push(`${where} has ${names.length} names, the chain allows ${perAddress} per address`);
    }
    for (const name of names) {
      if (min > 0 && name.length < min) problems.push(`${where}: "${name}" is shorter than ${min} characters`);
      if (max > 0 && name.length > max) problems.push(`${where}: "${name}" is longer than ${max} characters`);
      if (blocked.has(name)) problems.push(`${where}: "${name}" is on the chain's blocked-names list`);
    }
  }
  if (problems.length > 0) {
    const from = versionLabel ? `the ${versionLabel} reference genesis` : "the reference genesis";
    throw new Error(`account names break the x/name rules in ${from}: ${problems.join("; ")}`);
  }
}

/**
 * Register the names of members who hold no council seat in x/name: a record
 * per name, and an owner record whose primary name is the member's first. (A
 * council account's names go to founding_members, applyFoundingMembers.) last_active_time is the genesis
 * time, as a registration would set it: a zero there reads as an owner
 * silent since 1970, whose names anyone may scavenge. Runs after
 * applyReferenceGenesis; idempotent (a re-run replaces what it wrote).
 */
export function applyMemberNames(
  genesis: Json,
  spec: LaunchSpec,
  accounts: Record<string, string>,
): Json {
  const named = namedAccounts(spec).filter(({ acct }) => !acct.council);
  if (named.length === 0) return genesis;
  const app = genesis.app_state as Json;
  if (!app.name) throw new Error("genesis has no name module state");
  const genesisTime = Math.floor(Date.parse(String(genesis.genesis_time)) / 1000);
  if (!Number.isFinite(genesisTime) || genesisTime <= 0) {
    throw new Error(`genesis has no usable genesis_time (${genesis.genesis_time}) to date member names with`);
  }
  const owners = new Map<string, string[]>();
  for (const { acct, names } of named) {
    const address = acct.address ?? accounts[`acct-${acct.name}`];
    if (!address) throw new Error(`no address for member account ${acct.name}`);
    owners.set(address, names);
  }
  const seeded = new Set([...owners.values()].flat());
  app.name.name_records = ((app.name.name_records ?? []) as Json[]).filter((r) => !seeded.has(r.name));
  app.name.owner_infos = ((app.name.owner_infos ?? []) as Json[]).filter((o) => !owners.has(o.address));
  for (const [address, names] of owners) {
    for (const name of names) {
      app.name.name_records.push({ name, owner: address, data: "", target: "", target_accepted: false });
    }
    app.name.owner_infos.push({
      address,
      primary_name: names[0],
      last_active_time: String(genesisTime),
      scavengeable: false,
    });
  }
  return genesis;
}

export function applyGenesisMembers(
  genesis: Json,
  reference: Json,
  spec: LaunchSpec,
  accounts: Record<string, string>,
): Json {
  const members = spec.accounts.initial.filter((a) => a.member);
  if (members.length === 0) return genesis;

  const refMembers = (reference.app_state?.rep?.member_map ?? []) as Json[];
  const coreTemplate =
    refMembers.find((m) => m.trust_level === "TRUST_LEVEL_CORE") ?? refMembers[0];
  if (!coreTemplate) {
    throw new Error("reference genesis has no rep members to model spec members on");
  }

  const app = genesis.app_state as Json;
  const seasonUsername = hasSeasonUsername(reference);
  for (const acct of members) {
    const address = acct.address ?? accounts[`acct-${acct.name}`];
    if (!address) throw new Error(`no address for member account ${acct.name}`);
    const opts: {
      trustLevel?: string | undefined;
      dreamBalance?: string | undefined;
      username?: string | undefined;
      displayName?: string | undefined;
      achievements?: string[] | undefined;
    } = typeof acct.member === "object" ? acct.member : {};
    const level = `TRUST_LEVEL_${(opts.trustLevel ?? "core").toUpperCase()}`;
    // the reference seed for this level carries the network's convention for
    // starting dream balance and invitation credits; levels the reference
    // never seeded (e.g. "new") start empty-handed
    const template = refMembers.find((m) => m.trust_level === level) ?? coreTemplate;
    const sameLevel = template.trust_level === level;
    app.rep.member_map.push({
      ...template,
      address,
      trust_level: level,
      dream_balance: opts.dreamBalance ?? (sameLevel ? template.dream_balance : "0"),
      invitation_credits: sameLevel ? template.invitation_credits : 0,
      staked_dream: "0",
      lifetime_earned: opts.dreamBalance ?? (sameLevel ? template.dream_balance : "0"),
      lifetime_burned: "0",
      reputation_scores: {},
      lifetime_reputation: {},
      trust_level_updated_at: 0,
      joined_season: 0,
      joined_at: 0,
      invited_by: "",
      invitation_chain: [],
      status: "MEMBER_STATUS_ACTIVE",
      zeroed_at: 0,
      zeroed_count: 0,
      last_decay_epoch: 0,
      // no tip counter: v1.0.48 turned field 19 from a count
      // (tips_given_this_epoch) into an amount (tips_sent_this_epoch), and
      // leaving it out reads as zero under either shape
      last_tip_epoch: 0,
      completed_interims_count: 0,
      completed_initiatives_count: 0,
    });
    app.season.member_profile_map.push({
      address,
      ...(seasonUsername ? { username: opts.username ?? "" } : {}),
      display_name: opts.displayName ?? "",
      display_title: "",
      achievements: opts.achievements ?? [],
      unlocked_titles: [],
      season_xp: 0,
      season_level: 0,
      lifetime_xp: 0,
      votes_cast: 0,
      challenges_won: 0,
      jury_duties_completed: 0,
      forum_helpful_count: 0,
      invitations_successful: 0,
    });
  }
  return genesis;
}

/**
 * Seed the genesis community pool (accounts.communityPool): the
 * distribution fee_pool entry must be backed by a matching balance on the
 * distribution module account, which must itself exist in auth, and the
 * bank supply must cover it — x/distribution's InitGenesis invariant
 * rejects any of the four missing. The module address is the SDK
 * derivation: sha256(module name) truncated to 20 bytes.
 *
 * Runs AFTER genesis accounts are added (it appends to auth.accounts and
 * recomputes supply from balances) and idempotently: re-runs after gentx
 * pauses must not double-seed.
 */
export function applyCommunityPool(genesis: Json, spec: LaunchSpec): Json {
  const amount = spec.accounts.communityPool;
  if (!amount) return genesis;
  const denom = spec.token.bondDenom ?? spec.token.baseDenom;
  const app = genesis.app_state as Json;
  const address = toBech32(
    spec.network.bech32Prefix,
    sha256(new TextEncoder().encode("distribution")).slice(0, 20),
  );

  const balances = (app.bank.balances ?? []) as Json[];
  if (!balances.some((b) => b.address === address)) {
    balances.push({ address, coins: [{ denom, amount }] });
    app.bank.balances = balances;

    const accounts = (app.auth.accounts ?? []) as Json[];
    accounts.push({
      "@type": "/cosmos.auth.v1beta1.ModuleAccount",
      base_account: {
        // account numbers are reassigned contiguously by auth InitGenesis;
        // this just has to be unique within the file
        account_number: String(accounts.length),
        address,
        pub_key: null,
        sequence: "0",
      },
      name: "distribution",
      permissions: [],
    });
    app.auth.accounts = accounts;

    const supply = (app.bank.supply ?? []) as Json[];
    const entry = supply.find((s) => s.denom === denom);
    if (entry) entry.amount = String(BigInt(entry.amount) + BigInt(amount));
    else supply.push({ denom, amount });
    app.bank.supply = supply;
  }

  app.distribution.fee_pool = { community_pool: [{ denom, amount }] };
  return genesis;
}

/**
 * Fail the build if any of the reference network's own accounts survived the
 * overlay into the genesis being assembled.
 *
 * applyReferenceGenesis keeps the reference's module params and bootstrap
 * state while replacing everything address-keyed, but it does that with a
 * hand-maintained list of fields to skip, zero or replace. Every time the
 * chain repo seeds a new address-bearing field, that list silently grows a
 * hole — and the symptom is not a crash. x/commons founding_members was
 * exactly this: non-empty, it overrides the image's compiled-in founders, so
 * a leak means BootstrapGovernance looks up addresses the launched chain has
 * never heard of, logs "No founding member accounts found in genesis!" and
 * returns. The chain starts, produces blocks, and has no councils — and
 * council creation permissions live on the councils, so it can never grow
 * one.
 *
 * The check is the reference's own BaseAccounts: those are precisely the
 * human accounts of the reference network, and none of them belongs in a new
 * chain. Module accounts are deliberately not checked — their addresses are
 * derived from the module name and are identical on every chain sharing the
 * bech32 prefix, so params that legitimately name one (session's
 * authorized_grant_creators) are not leaks.
 *
 * `placed` are the addresses the launcher put in itself. A canonical-network
 * relaunch legitimately reuses the reference's addresses, but only when the
 * spec names them explicitly — which is the difference between a deliberate
 * reuse and a leak.
 */
export function assertNoReferenceAccounts(
  genesis: Json,
  reference: Json,
  placed: Iterable<string>,
): void {
  const allowed = new Set(placed);
  const refHuman = ((reference.app_state?.auth?.accounts ?? []) as Json[])
    .filter((a) => a["@type"] === "/cosmos.auth.v1beta1.BaseAccount")
    .map((a) => a.address as string)
    .filter((a): a is string => Boolean(a) && !allowed.has(a));
  if (refHuman.length === 0) return;

  // One pass over the serialized genesis per module, so the error can name
  // the module that carried the address rather than just the address.
  const found: string[] = [];
  for (const [module, state] of Object.entries((genesis.app_state ?? {}) as Json)) {
    const blob = JSON.stringify(state);
    for (const address of refHuman) {
      if (blob.includes(address)) found.push(`${module}: ${address}`);
    }
  }
  if (found.length > 0) {
    throw new Error(
      "reference genesis accounts leaked into the launched chain's genesis — " +
        "applyReferenceGenesis needs to strip the field carrying them:\n  " +
        found.join("\n  ") +
        "\nThese addresses belong to the reference network and do not exist on " +
        "this chain; state keyed to them is silently inert at InitGenesis.",
    );
  }
}

/**
 * Fail a spec that leans on the image's compiled-in founders but does not
 * place them where the image expects.
 *
 * With no account flagged `council`, founding_members stays empty and the
 * x/commons bootstrap seats the founder addresses compiled into the image
 * (GenesisNames / GenesisHandles), giving each its council seat, display name
 * and reserved handles. That only works for accounts the spec puts at exactly
 * those addresses. The reference genesis vendored with the same chain version
 * is generated from the same founder roster, so its members are the compiled
 * list.
 *
 * The failure this catches is silent: when the chain repo swaps a founder's
 * address (a lost key, 2026-11-09: gilda on v1.0.58) and a stored spec still
 * carries the old one, the chain starts and runs, the member keeps her DREAM
 * and profile at the old address, and the bootstrap finds no account at the
 * new one, so she has no name, no handles and no seat.
 *
 * It applies only to a relaunch of the reference network itself: a spec that
 * flags council accounts brings its own founders, and one that reuses no
 * reference address is a different chain (validateSpec covers that case).
 * Every reference member must then be at its reference address. A spec
 * account carrying a founder's name at another address is named in the
 * error.
 */
export function assertCompiledFoundersMatch(
  spec: LaunchSpec,
  reference: Json,
  versionLabel?: string,
): void {
  if (spec.join) return;
  if (spec.accounts.initial.some((a) => a.council)) return;

  const app = (reference.app_state ?? {}) as Json;
  const usernames = new Map<string, string>(
    ((app.season?.member_profile_map ?? []) as Json[]).map((p) => [p.address, profileHandle(p)]),
  );
  const founders = ((app.rep?.member_map ?? []) as Json[])
    .map((m) => m.address as string)
    .filter(Boolean)
    .map((address) => ({ address, username: usernames.get(address) ?? "" }));
  if (founders.length === 0) return;

  const explicit = spec.accounts.initial
    .map((acct, i) => ({ acct, i }))
    .filter(({ acct }) => Boolean(acct.address));
  const founderSet = new Set(founders.map((f) => f.address));
  // reusing no reference address means this is not a relaunch of that network
  if (!explicit.some(({ acct }) => founderSet.has(acct.address!))) return;

  const placed = new Set(explicit.map(({ acct }) => acct.address!));
  const accountUsername = (acct: (typeof spec.accounts.initial)[number]): string | undefined =>
    typeof acct.member === "object" ? acct.member.username : undefined;
  const from = versionLabel ? `the ${versionLabel} reference genesis` : "the reference genesis";

  const problems: string[] = [];
  for (const founder of founders) {
    if (placed.has(founder.address)) continue;
    const label = founder.username || "an unnamed founder";
    const stale = founder.username
      ? explicit.find(
          ({ acct }) =>
            !founderSet.has(acct.address!) &&
            (acct.name === founder.username || accountUsername(acct) === founder.username),
        )
      : undefined;
    problems.push(
      stale
        ? `accounts.initial[${stale.i}] (${stale.acct.name}) is at ${stale.acct.address}, but ` +
            `${from} and the image's compiled-in founders put ${label} at ${founder.address}`
        : `${label} (${founder.address}) is a compiled-in founder in ${from} but is missing ` +
            `from accounts.initial`,
    );
  }
  if (problems.length > 0) {
    throw new Error(
      "founder accounts do not match the image: " +
        problems.join("; ") +
        ". Fix: \"load spec into editor\", set those accounts' address to the image's, then " +
        "reset from the edited spec (or flag council accounts to choose the founders " +
        "explicitly). Otherwise the chain starts with those founders lacking their council " +
        "seat, display name and handles, because the spec relaunches the reference network on " +
        "the image's compiled-in founders (no account is flagged council).",
    );
  }
}

/**
 * Write x/commons founding_members from spec accounts flagged `council`.
 * The chain's InitGenesis bootstrap builds the founding councils from this
 * list when it is non-empty, instead of the image's compiled-in founder
 * addresses (GenesisNames), which a launched chain's generated accounts can
 * never match. Runs after applyReferenceGenesis, which clears the field —
 * the reference network's own founding members are not a default for a new
 * chain. With no council accounts it therefore stays empty and the
 * compiled-in founders apply, which validateSpec only allows when
 * explicit-address accounts might match them.
 */
export function applyFoundingMembers(
  genesis: Json,
  spec: LaunchSpec,
  accounts: Record<string, string>,
): Json {
  const councils = spec.accounts.initial.filter((a) => a.council);
  if (councils.length === 0) return genesis;

  const app = genesis.app_state as Json;
  if (!app.commons) throw new Error("genesis has no commons module state");
  app.commons.founding_members = councils.map((acct) => {
    const address = acct.address ?? accounts[`acct-${acct.name}`];
    if (!address) throw new Error(`no address for council account ${acct.name}`);
    const opts = typeof acct.council === "object" ? acct.council : {};
    return {
      address,
      display_name: opts.displayName ?? acct.name.charAt(0).toUpperCase() + acct.name.slice(1),
      handles: accountNames(acct),
      founder: opts.founder ?? false,
    };
  });
  return genesis;
}

/**
 * Apply spec.chainParams + denoms directly onto genesis JSON (§12.4:
 * direct manipulation, no Python dependency). Runs after
 * applyReferenceGenesis: only touches fields the spec sets, so the
 * reference network's values stand unless the user overrides them.
 */
export function applyChainParams(genesis: Json, spec: LaunchSpec): Json {
  const p = spec.chainParams;
  const app = genesis.app_state as Json;
  const bondDenom = spec.token.bondDenom ?? spec.token.baseDenom;

  const staking = app.staking?.params as Json | undefined;
  if (staking) {
    staking.bond_denom = bondDenom;
    if (p.staking?.unbondingTime) staking.unbonding_time = p.staking.unbondingTime;
    if (p.staking?.maxValidators !== undefined) staking.max_validators = p.staking.maxValidators;
  }

  const gov = app.gov?.params as Json | undefined;
  if (gov) {
    if (p.gov?.votingPeriod) {
      gov.voting_period = p.gov.votingPeriod;
      // invariant: expedited_voting_period < voting_period
      const seconds = parseInt(p.gov.votingPeriod, 10);
      gov.expedited_voting_period = `${Math.max(1, Math.floor(seconds / 2))}s`;
    }
    if (p.gov?.minDeposit) {
      gov.min_deposit = [{ denom: bondDenom, amount: p.gov.minDeposit }];
      // invariant: expedited_min_deposit > min_deposit (SDK default ratio: 5x)
      gov.expedited_min_deposit = [
        { denom: bondDenom, amount: (5n * BigInt(p.gov.minDeposit)).toString() },
      ];
    }
  }

  const mint = app.mint?.params as Json | undefined;
  if (mint) {
    mint.mint_denom = bondDenom;
    if (p.mint?.inflationMin !== undefined) mint.inflation_min = dec(p.mint.inflationMin);
    if (p.mint?.inflationMax !== undefined) mint.inflation_max = dec(p.mint.inflationMax);
    if (p.mint?.goalBonded !== undefined) mint.goal_bonded = dec(p.mint.goalBonded);
  }

  const distribution = app.distribution?.params as Json | undefined;
  if (distribution && p.distribution?.communityTax !== undefined) {
    distribution.community_tax = dec(p.distribution.communityTax);
  }

  const slashing = app.slashing?.params as Json | undefined;
  if (slashing && p.slashing) {
    const s = p.slashing;
    if (s.signedBlocksWindow !== undefined)
      slashing.signed_blocks_window = String(s.signedBlocksWindow);
    if (s.minSignedPerWindow !== undefined)
      slashing.min_signed_per_window = dec(s.minSignedPerWindow);
    if (s.downtimeJailDuration) slashing.downtime_jail_duration = s.downtimeJailDuration;
    if (s.slashFractionDowntime !== undefined)
      slashing.slash_fraction_downtime = dec(s.slashFractionDowntime);
    if (s.slashFractionDoubleSign !== undefined)
      slashing.slash_fraction_double_sign = dec(s.slashFractionDoubleSign);
  }

  // The reference's session ceilings stand (v1.0.56: 7 days for broad keys,
  // 30 for the narrow ones the daemons use) unless the spec sets its own
  const session = app.session?.params as Json | undefined;
  const maxDays = spec.chainParams.session?.maxExpirationDays;
  if (session && maxDays) {
    const maxSecs = maxDays * 86_400;
    session.max_expiration = `${maxSecs}s`;
    // the chain refuses a narrow ceiling below max_expiration; older
    // binaries have no such field
    const narrow = session.narrow_session_max_expiration;
    if (typeof narrow === "string" && Number(narrow.replace(/s$/, "")) < maxSecs) {
      session.narrow_session_max_expiration = `${maxSecs}s`;
    }
  }

  // Legacy module some chains still carry; keep its denom consistent if present.
  const crisis = app.crisis as Json | undefined;
  if (crisis?.constant_fee) crisis.constant_fee.denom = bondDenom;

  return genesis;
}

export interface CommissionFlags {
  rate: string;
  maxRate: string;
  maxChangeRate: string;
}

export function commissionFlags(spec: LaunchSpec): CommissionFlags {
  const d = spec.chainParams.validatorDefaults;
  return {
    rate: dec(d?.commissionRate ?? 0.05),
    maxRate: dec(d?.commissionMaxRate ?? 0.2),
    maxChangeRate: dec(d?.commissionMaxChangeRate ?? 0.01),
  };
}
