import { describe, expect, it } from "vitest";
import { incompatibleReleaseReason } from "../src/fleet-ops.js";

describe("incompatibleReleaseReason", () => {
  it("names a release older than the chain, from the handshake or from block sync", () => {
    // 2026-12-09 devnet sentry-1: v1.1.3 over data the v1.1.4 upgrade had migrated
    for (const logs of [
      "Error: error during handshake: error on replay: wrong app version 0, upgrade handler is missing for artifact-inscriptions upgrade plan\n",
      "panic: Failed to process committed block (585901:6058E5F4): wrong app version 0, upgrade handler is missing for artifact-inscriptions upgrade plan\n",
    ]) {
      const r = incompatibleReleaseReason(logs)!;
      expect(r).toContain("older than the chain");
      expect(r).toContain('"artifact-inscriptions"');
    }
  });

  it("names a state format change (devnet 2026-09-30)", () => {
    const logs =
      "3:02PM INF starting ABCI with CometBFT\n" +
      "Error: error during handshake: error on replay: collections: encoding error: value " +
      "decode: proto: wrong wireType = 0 for field MaxTipsSentPerEpoch\n";
    const r = incompatibleReleaseReason(logs)!;
    expect(r).toContain("cannot read the chain's stored state");
    expect(r).toContain("MaxTipsSentPerEpoch");
  });

  it("names a replay that diverges", () => {
    const r = incompatibleReleaseReason(
      "Error: error during handshake: error on replay: wrong Block.Header.AppHash.  Expected 0A, got 0B\n",
    )!;
    expect(r).toContain("different results");
  });

  it("names upgrade-height mismatches either way", () => {
    expect(
      incompatibleReleaseReason('ERR BINARY UPDATED BEFORE TRIGGER! UPGRADE "v2" - in binary but not executed on chain'),
    ).toContain('expects the "v2" upgrade');
    expect(incompatibleReleaseReason('ERR UPGRADE "v2" NEEDED at height: 100: ')).toContain(
      'waiting for the "v2" upgrade',
    );
  });

  it("falls back to the raw handshake error, and ignores healthy logs", () => {
    expect(incompatibleReleaseReason("Error: error during handshake: something new\n")).toContain(
      "something new",
    );
    expect(incompatibleReleaseReason("INF committed state height=5\n")).toBeUndefined();
    // the plan being installed: the old binary's line, not the new image's
    expect(incompatibleReleaseReason('ERR UPGRADE "v2" NEEDED at height: 100: ', "v2")).toBeUndefined();
    expect(incompatibleReleaseReason('ERR UPGRADE "v3" NEEDED at height: 100: ', "v2")).toContain("v3");
  });
});
