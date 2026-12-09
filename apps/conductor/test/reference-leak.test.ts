import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyReferenceGenesis, assertCompiledFoundersMatch, applyFoundingMembers, applyMemberNames, assertMemberNames, assertNoReferenceAccounts, assertNoSeasonUsername, profileHandle } from "../src/genesis-params.js";

/**
 * The guard that keeps the reference network's own accounts out of a launched
 * chain's genesis. applyReferenceGenesis strips the address-keyed half of the
 * reference field by field, which is a denylist: every address-bearing field
 * the chain repo adds is a hole until someone notices. The failure is silent
 * at runtime — x/commons treats a non-empty founding_members as an override of
 * the image's compiled-in founders, so a leak produces a chain that starts,
 * produces blocks, and has no councils — so it has to fail at build time.
 */

const vendor = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../vendor/sparkdream-deploy/network",
);
const load = (net: string) =>
  JSON.parse(fs.readFileSync(path.join(vendor, net, "genesis.json"), "utf8"));

describe("assertNoReferenceAccounts", () => {
  it("passes when the launched genesis shares no accounts with the reference", () => {
    const reference = load("devnet");
    const clean = { app_state: { commons: { founding_members: [] }, rep: { member_map: [] } } };
    expect(() => assertNoReferenceAccounts(clean, reference, [])).not.toThrow();
  });

  it("catches a reference founding_members block that survived the overlay", () => {
    const reference = load("devnet");
    const leaked = {
      app_state: { commons: { founding_members: reference.app_state.commons.founding_members } },
    };
    expect(() => assertNoReferenceAccounts(leaked, reference, [])).toThrow(/commons: sprkdrm/);
  });

  it("catches the testnet welcome post's author", () => {
    const reference = load("testnet");
    const leaked = { app_state: { blog: reference.app_state.blog } };
    expect(() => assertNoReferenceAccounts(leaked, reference, [])).toThrow(/blog: sprkdrm/);
  });

  it("allows an address the spec placed deliberately (canonical relaunch)", () => {
    const reference = load("devnet");
    const members = reference.app_state.commons.founding_members as { address: string }[];
    const leaked = { app_state: { commons: { founding_members: members } } };
    expect(() =>
      assertNoReferenceAccounts(leaked, reference, members.map((m) => m.address)),
    ).not.toThrow();
  });

  it("does not flag module addresses, which are identical on every chain", () => {
    const reference = load("devnet");
    const session = { app_state: { session: reference.app_state.session } };
    expect(() => assertNoReferenceAccounts(session, reference, [])).not.toThrow();
  });
});

/**
 * The reference network's seeded blog content is wanted on a relaunch of that
 * same network and wrong on any other chain. The spec's explicit addresses are
 * what tells the two apart.
 */
describe("applyReferenceGenesis / reference blog content", () => {
  const reference = load("testnet");
  const author = reference.app_state.blog.posts[0].creator as string;

  const specWith = (addresses: string[]) =>
    ({
      token: { baseDenom: "uspark.newchain", displayDenom: "SPARK", dreamDisplayDenom: "DREAM", exponent: 6 },
      accounts: { initial: addresses.map((address, i) => ({ name: `a${i}`, address })) },
    }) as any;

  const skeleton = () => ({
    app_state: {
      blog: { posts: [], post_count: "1", replies: [], reply_count: "1", reactions: [], reaction_counts: [] },
      staking: { params: {} },
      identity: { identity: {} },
    },
  });

  it("drops the welcome post when its author is not among the spec's accounts", () => {
    const genesis = skeleton();
    applyReferenceGenesis(genesis, reference, specWith(["sprkdrm1someoneelse"]));
    expect(genesis.app_state.blog.posts).toHaveLength(0);
    expect(genesis.app_state.blog.post_count).toBe("1");
  });

  it("keeps the welcome post when the spec carries its author over", () => {
    const genesis = skeleton();
    applyReferenceGenesis(genesis, reference, specWith([author]));
    expect(genesis.app_state.blog.posts).toHaveLength(1);
    expect(genesis.app_state.blog.posts[0].creator).toBe(author);
    expect(genesis.app_state.blog.post_count).toBe(reference.app_state.blog.post_count);
  });
});

/**
 * A relaunch of a reference network that leans on the image's compiled-in
 * founders (no council accounts) must place every founder at the address the
 * image compiles in. 2026-11-09: v1.0.58 moved gilda to a new address after a
 * lost key; the stored testnet spec still carried the old one, and the chain
 * started with her DREAM and profile at the old address and no name.
 */
describe("assertCompiledFoundersMatch", () => {
  const reference = load("testnet");
  const profiles = new Map<string, string>(
    (reference.app_state.season.member_profile_map as { address: string }[]).map(
      (p) => [p.address, profileHandle(p)],
    ),
  );
  const founders = (reference.app_state.rep.member_map as { address: string }[]).map((m, i) => ({
    name: profiles.get(m.address) || `account${i + 1}`,
    address: m.address,
  }));
  const gilda = founders.find((f) => f.name === "gilda")!;
  const OLD_GILDA = "sprkdrm1x39wrr0l8x5lvxzuwff65t7zkw23fyyeres2mu";

  const specOf = (accounts: { name: string; address: string; council?: boolean }[], extra: object = {}) =>
    ({
      accounts: {
        initial: accounts.map((a) => ({
          ...a,
          amount: "1",
          member: { trustLevel: "established", username: a.name.startsWith("account") ? undefined : a.name },
        })),
      },
      ...extra,
    }) as any;

  it("passes when every compiled-in founder is at its reference address", () => {
    expect(() => assertCompiledFoundersMatch(specOf(founders), reference)).not.toThrow();
  });

  it("names a founder whose account sits at a superseded address", () => {
    const stale = founders.map((f) => (f.name === "gilda" ? { ...f, address: OLD_GILDA } : f));
    expect(() => assertCompiledFoundersMatch(specOf(stale), reference, "v1.0.58")).toThrow(
      new RegExp(`\\(gilda\\) is at ${OLD_GILDA}, but the v1.0.58 reference genesis .* ${gilda.address}`),
    );
  });

  it("reports a compiled-in founder missing from the spec", () => {
    const missing = founders.filter((f) => f.name !== "gilda");
    expect(() => assertCompiledFoundersMatch(specOf(missing), reference)).toThrow(
      new RegExp(`gilda \\(${gilda.address}\\) is a compiled-in founder .* missing`),
    );
  });

  it("does not apply when the spec chooses its founders with council accounts", () => {
    const stale = founders.map((f) =>
      f.name === "gilda" ? { ...f, address: OLD_GILDA, council: true } : f,
    );
    expect(() => assertCompiledFoundersMatch(specOf(stale), reference)).not.toThrow();
  });

  it("does not apply to a chain that reuses no reference address", () => {
    const other = [{ name: "phoenix", address: OLD_GILDA }];
    expect(() => assertCompiledFoundersMatch(specOf(other), reference)).not.toThrow();
  });

  it("does not apply in join mode", () => {
    const stale = founders.map((f) => (f.name === "gilda" ? { ...f, address: OLD_GILDA } : f));
    expect(() =>
      assertCompiledFoundersMatch(specOf(stale, { join: { chainId: "sparkdream-test-1" } }), reference),
    ).not.toThrow();
  });
});

/**
 * From v1.1.3 the season profile has no username. A spec that still seeds one
 * is refused where a genesis is built, so nobody learns after launch that the
 * member has no handle.
 */
describe("assertNoSeasonUsername", () => {
  const reference = load("testnet");
  const withUsernames = {
    app_state: { season: { member_profile_map: [{ address: "a", username: "zenith", display_name: "Zenith" }] } },
  };
  const specOf = (member: object, extra: object = {}) =>
    ({
      accounts: {
        initial: [
          { name: "phoenix", generate: true, amount: "1", member: true },
          { name: "aurora", generate: true, amount: "1", member },
        ],
      },
      ...extra,
    }) as never;

  it("refuses a seeded username on a chain without one, naming the account", () => {
    expect(() => assertNoSeasonUsername(specOf({ username: "aurora" }), reference, "v1.1.4")).toThrow(
      /accounts\.initial\[1\] \(aurora\), but chain v1\.1\.4 has no season username/,
    );
  });

  it("accepts members without a username", () => {
    expect(() => assertNoSeasonUsername(specOf({ displayName: "Aurora" }), reference)).not.toThrow();
  });

  it("accepts a username on a chain whose profile still has one", () => {
    expect(() => assertNoSeasonUsername(specOf({ username: "aurora" }), withUsernames)).not.toThrow();
  });

  it("does not apply in join mode", () => {
    expect(() =>
      assertNoSeasonUsername(specOf({ username: "aurora" }, { join: { chainId: "sparkdream-test-1" } }), reference),
    ).not.toThrow();
  });
});

/**
 * Genesis import writes x/name records as they come, so member.names has to
 * pass the rules a registration would, read from the chain's own params.
 */
describe("member names", () => {
  const reference = load("testnet");
  const params = reference.app_state.name.params;
  const specOf = (names: string[], extra: object = {}) =>
    ({
      accounts: {
        initial: [
          { name: "phoenix", generate: true, amount: "1", member: true, council: { founder: true } },
          { name: "aurora", generate: true, amount: "1", member: { names } },
        ],
      },
      ...extra,
    }) as never;

  it("accepts names inside the chain's limits", () => {
    expect(() => assertMemberNames(specOf(["aurora", "zenith"]), reference)).not.toThrow();
  });

  it("refuses a name that is too short, too long or blocked, and too many for one address", () => {
    const short = "a".repeat(Number(params.min_name_length) - 1);
    const long = "a".repeat(Number(params.max_name_length) + 1);
    const blocked = String(params.blocked_names[0]).toLowerCase();
    expect(() => assertMemberNames(specOf([short]), reference, "v1.1.4")).toThrow(
      /the v1\.1\.4 reference genesis: accounts\.initial\[1\] \(aurora\): .* is shorter than/,
    );
    expect(() => assertMemberNames(specOf([long]), reference)).toThrow(/is longer than/);
    expect(() => assertMemberNames(specOf([blocked]), reference)).toThrow(/blocked-names list/);
    const many = Array.from({ length: Number(params.max_names_per_address) + 1 }, (_, n) => `zenith${n}`);
    expect(() => assertMemberNames(specOf(many), reference)).toThrow(/the chain allows \d+ per address/);
  });

  it("checks a council account's names too, under either spelling", () => {
    const blocked = String(params.blocked_names[0]).toLowerCase();
    const council = (extra: object) =>
      ({ accounts: { initial: [{ name: "phoenix", generate: true, amount: "1", ...extra }] } }) as never;
    expect(() =>
      assertMemberNames(council({ member: { names: [blocked] }, council: { founder: true } }), reference),
    ).toThrow(/accounts\.initial\[0\] \(phoenix\): .* blocked-names list/);
    expect(() =>
      assertMemberNames(council({ member: true, council: { founder: true, handles: [blocked] } }), reference),
    ).toThrow(/blocked-names list/);
  });

  it("leaves a council account's names to the governance bootstrap", () => {
    const genesis = {
      genesis_time: "2026-12-09T15:00:00Z",
      app_state: { name: { name_records: [], owner_infos: [] }, commons: { founding_members: [] } },
    };
    const spec = {
      accounts: {
        initial: [{ name: "phoenix", generate: true, amount: "1", member: { names: ["phoenix", "zenith"] }, council: { founder: true } }],
      },
    } as never;
    const accounts = { "acct-phoenix": "sprkdrm1phoenix" };
    applyMemberNames(genesis, spec, accounts);
    applyFoundingMembers(genesis, spec, accounts);
    expect(genesis.app_state.name.name_records).toEqual([]);
    expect(genesis.app_state.commons.founding_members).toEqual([
      { address: "sprkdrm1phoenix", display_name: "Phoenix", handles: ["phoenix", "zenith"], founder: true },
    ]);
  });

  it("writes the records once, however often it runs", () => {
    const genesis = {
      genesis_time: "2026-12-09T15:00:00Z",
      app_state: { name: { name_records: [], owner_infos: [] } },
    };
    const accounts = { "acct-aurora": "sprkdrm1aurora" };
    applyMemberNames(genesis, specOf(["aurora", "zenith"]), accounts);
    applyMemberNames(genesis, specOf(["aurora", "zenith"]), accounts);
    expect(genesis.app_state.name.name_records.map((r: { name: string }) => r.name)).toEqual(["aurora", "zenith"]);
    expect(genesis.app_state.name.owner_infos).toEqual([
      { address: "sprkdrm1aurora", primary_name: "aurora", last_active_time: "1796828400", scavengeable: false },
    ]);
  });
});
