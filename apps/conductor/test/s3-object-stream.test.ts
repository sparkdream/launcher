import { describe, expect, it } from "vitest";
import { s3ObjectSize, s3ObjectStream } from "../src/data-backup.js";

const s3 = { endpoint: "https://endpoint.4everland.co", bucket: "bk", region: "us-west-2", accessKeyId: "AK", secret: "s3cr3t" };
const object = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

/**
 * A bucket holding `object`: each response is cut after `cuts[n]` bytes
 * (the stream errors, as a connection closed early does), or refused with
 * a status when the entry is negative. Past the list, responses are whole.
 */
function bucket(cuts: number[]) {
  const ranges: string[] = [];
  const fetchFn = (async (url: string, init?: { headers?: Record<string, string> }) => {
    expect(new URL(url).pathname).toBe("/bk/pre/media.tar.age");
    const range = init?.headers?.range ?? "";
    ranges.push(range);
    const m = /^bytes=(\d+)-(\d*)$/.exec(range)!;
    const from = Number(m[1]);
    const to = m[2] ? Number(m[2]) : object.length - 1;
    const cut = cuts.shift();
    if (cut !== undefined && cut < 0) return new Response("no", { status: -cut });
    const bytes = object.subarray(from, to + 1);
    // the bytes in one read, the failure in the next (an errored stream drops what it still holds)
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (cut === undefined) {
          c.enqueue(bytes);
          c.close();
        } else if (cut > 0 && !sent) {
          sent = true;
          c.enqueue(bytes.subarray(0, cut));
        } else c.error(new Error("terminated"));
      },
    });
    return new Response(body, { status: 206, headers: { "content-range": `bytes ${from}-${to}/${object.length}` } });
  }) as unknown as typeof fetch;
  return { fetchFn, ranges };
}

async function read(cuts: number[]) {
  const b = bucket(cuts);
  const waits: number[] = [];
  const parts: Uint8Array[] = [];
  const deps = { fetch: b.fetchFn, sleep: async (ms: number) => void waits.push(ms) };
  for await (const p of s3ObjectStream(s3, "pre/media.tar.age", object.length, deps)) parts.push(p);
  return { got: Buffer.concat(parts), ranges: b.ranges, waits };
}

describe("reading a backup file out of the bucket for a browser", () => {
  it("asks an object's size with a one-byte read", async () => {
    const b = bucket([]);
    expect(await s3ObjectSize(s3, "pre/media.tar.age", b.fetchFn)).toBe(1000);
    expect(b.ranges).toEqual(["bytes=0-0"]);
    await expect(s3ObjectSize(s3, "pre/media.tar.age", bucket([-404]).fetchFn)).rejects.toThrow(/media\.tar\.age \(HTTP 404\)/);
  });

  it("carries on from the byte a cut response stopped at, with every byte once", async () => {
    const r = await read([400, 0, -503, 350]);
    expect(r.got.equals(object)).toBe(true);
    expect(r.ranges).toEqual(["bytes=0-", "bytes=400-", "bytes=400-", "bytes=400-", "bytes=750-"]);
    // no wait after a response that brought bytes, a growing one after those that brought none
    expect(r.waits).toEqual([0, 1000, 2000, 0]);
  });

  it("gives up after six responses in a row that bring nothing", async () => {
    await expect(read([100, 0, 0, 0, 0, 0, 0])).rejects.toThrow(/media\.tar\.age stopped at byte 100 of 1000 and would not continue: terminated/);
  });
});
