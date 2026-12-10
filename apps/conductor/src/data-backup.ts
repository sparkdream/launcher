import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { chainId, type LaunchSpec } from "@sparkdream/launch-spec";
import type { ConductorDb, FleetComponentRow, FleetOpProgress } from "./db.js";
import { AwaitUser, RerunFrom, type StepCtx, type StepDef } from "./engine.js";
import { componentRow, rowTarget, refreshSshEndpoints } from "./fleet-ops.js";
import { NODE_HOME, NODE_RUNNING_PROBE } from "./node-ops.js";
import type { Services, SshTarget } from "./services.js";
import { ageIdentityAt, resolveS3Secret } from "./steps/phase-bcd.js";
import type { GenerateKeysOutput } from "./steps/phase-a.js";

/**
 * Chain-data backups (robustness plan step 4). A node's data directory is
 * streamed (tar | zstd | age | s5cmd pipe, nothing written to its disk) to
 * the bucket the fleet's mesh backup already uses, under
 * sparkdream-launcher/<chain-id>/chain-data/, and a relaunched node restores
 * the latest one before its first boot instead of replaying the chain from
 * block 1. Full history is kept: it is the whole data directory, blocks
 * included.
 *
 * The node must be stopped for a consistent copy, and it is PID 1, so the
 * op restarts its container under a "launcher hold" (a deadline file the
 * entrypoint honours by not starting the node) and removes the hold when
 * the upload is done; the deadline brings the node back by itself if the
 * launcher never returns. The source is a sentry other than sentry-0 when
 * the fleet has one, so the public endpoints and the validator's main path
 * stay up. Needs a node image with s5cmd, age, zstd and the hold.
 */

/** Backups kept in the bucket: a rolling pair, older ones deleted once a new one passes its check. */
export const DATA_BACKUP_KEEP = 2;
const HOLD_FILE = `${NODE_HOME}/.launcher-hold`;
/** the height a node had when ensureHeld stopped it: a held node answers nothing */
const HELD_HEIGHT_FILE = `${NODE_HOME}/.launcher-held-height`;
/** A held node comes back by itself this long after the last refresh. */
const HOLD_SECS = 30 * 60;

export interface DataBackupStorage {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secret: string;
  prefix: string;
}

export interface DataBackupRecord {
  name: string;
  height: number;
  takenAt: string;
  from: string;
  /** sha256 of the genesis the chain ran when it was taken (a reset keeps the chain id) */
  genesisSha?: string;
  /** sha256 of the encrypted stream the node uploaded */
  sha256?: string;
  /** read back from the bucket and unpacked end to end after the upload;
   *  backups taken before 2026-10-05 never were, and two of those were corrupt */
  verified?: boolean;
  /** Why this copy is exempt from the rolling pair (the state just before a
   *  halt upgrade, say). A kept copy stays in the bucket until it is deleted
   *  by hand, and is never what a node starts from. */
  kept?: string;
  /** Size of the data directory when it was copied, in MB: what a restore
   *  writes back, so its progress can say how far along it is. Not recorded
   *  before 2026-12-09. */
  dataMb?: number;
}

/** Name prefix of a kept copy: the rolling prune on the node lists \`data-*\` only. */
const KEPT_PREFIX = "kept";
const BACKUP_NAME = /^(data|kept)-[0-9TZ]+-h\d+\.tar\.zst\.age$/;

/** sha256 of the fleet's genesis as the launcher holds it (val-0's home, the authority after a reset). */
export function fleetGenesisSha(nodeDir: (key: string) => string): string | undefined {
  const file = path.join(nodeDir("val-0"), "config", "genesis.json");
  if (!fs.existsSync(file)) return undefined;
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * When the fleet last did something that makes older chain data unusable
 * (a node upgrade, halt-upgrade or reset), in ms, or undefined.
 */
export function lastDataBreak(db: ConductorDb, launchId: string): number | undefined {
  const times = db
    .listFleetOps(launchId)
    .filter((o) => o.status === "done" && DATA_BREAKING_OPS.has(o.kind) && (o.kind !== "upgrade" || upgradesNodes(o.params_json)))
    .map((o) => Date.parse(o.created_at));
  return times.length > 0 ? Math.max(...times) : undefined;
}

function upgradesNodes(paramsJson: string): boolean {
  try {
    const components = (JSON.parse(paramsJson) as { components?: string[] }).components;
    return !Array.isArray(components) || components.some((k) => /^(val|sentry)-/.test(k));
  } catch {
    return true;
  }
}

/** Op kinds after which older chain data must not be restored. */
const DATA_BREAKING_OPS = new Set(["upgrade", "halt-upgrade", "reset-chain"]);

/**
 * Why a backup must not be restored into this fleet now, or null when it
 * can be: taken on another genesis (a reset since keeps the chain id, so
 * nothing else tells the chains apart), or before an upgrade or reset (the
 * running binary cannot replay the blocks between the backup and the
 * upgrade height).
 */
export function restoreBlocker(
  db: ConductorDb,
  launchId: string,
  nodeDir: (key: string) => string,
  record: DataBackupRecord,
): string | null {
  if (!record.verified) return `${record.name} was never read back after its upload, so it may not restore: delete it and take a new one`;
  if (record.kept) return `${record.name} is kept as the chain's state ${record.kept}: it is there to go back to by hand, not to start a node from`;
  const sha = fleetGenesisSha(nodeDir);
  if (record.genesisSha && sha && record.genesisSha !== sha) {
    return `${record.name} was taken on a different genesis (the chain was reset since)`;
  }
  const breaking = db
    .listFleetOps(launchId)
    .filter((o) => o.status === "done" && DATA_BREAKING_OPS.has(o.kind) && Date.parse(o.created_at) > Date.parse(record.takenAt))
    // an upgrade of service components only (bridge, frontend) leaves the chain binary alone
    .filter((o) => o.kind !== "upgrade" || upgradesNodes(o.params_json));
  if (breaking.length > 0) {
    return `${record.name} predates the fleet's ${breaking[breaking.length - 1]!.kind} (op ${breaking[breaking.length - 1]!.id}): take a new backup`;
  }
  return null;
}

/** Whether relaunched and added nodes start from the latest backup (default on). */
export function autoRestoreEnabled(db: ConductorDb, launchId: string): boolean {
  return db.getSetting(`data-restore-auto:${launchId}`) !== "off";
}

/** The fleet's mesh-backup bucket, reused for chain data; null when it has none. */
export function dataBackupStorage(spec: LaunchSpec, secretsDir: string): DataBackupStorage | null {
  const backup = spec.topology.headscale.backup;
  if (!backup) return null;
  const secret = resolveS3Secret(backup, secretsDir);
  if (!secret) return null;
  return {
    endpoint: backup.s3.endpoint,
    bucket: backup.s3.bucket,
    region: backup.s3.region,
    accessKeyId: backup.s3.accessKeyId,
    secret,
    prefix: `sparkdream-launcher/${chainId(spec)}/chain-data`,
  };
}

const historyKey = (launchId: string) => `data-backups:${launchId}`;

/** The backups the bucket holds for this fleet, newest first (the launcher's record of them). */
export function dataBackups(db: ConductorDb, launchId: string): DataBackupRecord[] {
  const raw = db.getSetting(historyKey(launchId));
  return raw ? (JSON.parse(raw) as DataBackupRecord[]) : [];
}

/** The newest backup of the rolling pair (a kept copy is not one a node starts from). */
export function lastDataBackup(db: ConductorDb, launchId: string): DataBackupRecord | null {
  return dataBackups(db, launchId).find((r) => !r.kept) ?? null;
}

/** The newest backup a node may start from (verified, same genesis, after any upgrade), or null. */
export function latestRestorable(
  db: ConductorDb,
  launchId: string,
  nodeDir: (key: string) => string,
): { record: DataBackupRecord | null; blocker: string | null } {
  const all = dataBackups(db, launchId);
  const record = all.find((r) => restoreBlocker(db, launchId, nodeDir, r) === null) ?? null;
  return { record, blocker: record || !all[0] ? null : restoreBlocker(db, launchId, nodeDir, all[0]) };
}

/**
 * A name for a new backup: the time to the second and the height, the time
 * moved on a second at a time past any name already recorded. A backup named
 * like a kept one would overwrite its object in the bucket and take its place
 * in the list, which two backups of one height within a second, or a clock
 * set back, would otherwise do.
 */
function newBackupName(db: ConductorDb, launchId: string, height: number, now = Date.now(), prefix = "data"): string {
  const taken = new Set(dataBackups(db, launchId).map((r) => r.name));
  for (let at = now; ; at += 1000) {
    const stamp = new Date(at).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const name = `${prefix}-${stamp}-h${height}.tar.zst.age`;
    if (!taken.has(name)) return name;
  }
}

/** Newest first: every kept copy, and the newest DATA_BACKUP_KEEP of the rest. */
function recordBackup(db: ConductorDb, launchId: string, record: DataBackupRecord): void {
  const all = [record, ...dataBackups(db, launchId).filter((r) => r.name !== record.name)];
  const rolling = new Set(all.filter((r) => !r.kept).slice(0, DATA_BACKUP_KEEP));
  db.setSetting(historyKey(launchId), JSON.stringify(all.filter((r) => r.kept || rolling.has(r))));
}

function forgetBackup(db: ConductorDb, launchId: string, name: string): void {
  db.setSetting(historyKey(launchId), JSON.stringify(dataBackups(db, launchId).filter((r) => r.name !== name)));
}

/**
 * Delete a backup from the bucket and from the fleet's record, through a
 * node that has the backup tools (the conductor holds no S3 client). An
 * object already gone counts as deleted.
 */
export async function deleteDataBackup(
  db: ConductorDb,
  services: Pick<Services, "ssh">,
  launchId: string,
  spec: LaunchSpec,
  secretsDir: string,
  target: SshTarget,
  name: string,
): Promise<void> {
  if (!BACKUP_NAME.test(name)) throw new Error(`not a chain-data backup name: ${name}`);
  const storage = dataBackupStorage(spec, secretsDir);
  if (!storage) throw new Error("this fleet has no backup bucket");
  await removeObject(services, secretsDir, storage, target, name);
  forgetBackup(db, launchId, name);
}

/** How long a download link works: long enough to resume a large download the next day. */
export const DOWNLOAD_LINK_SECS = 24 * 3600;

/**
 * A link that reads one object with no credentials (an S3 presigned GET,
 * SigV4 in the query), signed here: the conductor holds no S3 client, and a
 * link needs none. Path style, as the node's tools use with a custom
 * endpoint. Whoever has the link can read that object until it expires, and
 * nothing else in the bucket.
 */
export function presignGet(
  s3: Pick<DataBackupStorage, "endpoint" | "bucket" | "region" | "accessKeyId" | "secret">,
  key: string,
  expiresSecs: number,
  now = new Date(),
): string {
  const base = new URL(s3.endpoint);
  const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const pathname =
    base.pathname.replace(/\/+$/, "") + "/" + [s3.bucket, ...key.split("/").filter(Boolean)].map(enc).join("/");
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const day = stamp.slice(0, 8);
  const scope = `${day}/${s3.region}/s3/aws4_request`;
  const query = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${s3.accessKeyId}/${scope}`],
    ["X-Amz-Date", stamp],
    ["X-Amz-Expires", String(expiresSecs)],
    ["X-Amz-SignedHeaders", "host"],
  ]
    .map(([k, v]) => `${enc(k!)}=${enc(v!)}`)
    .join("&");
  const request = ["GET", pathname, query, `host:${base.host}`, "", "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = [
    "AWS4-HMAC-SHA256",
    stamp,
    scope,
    crypto.createHash("sha256").update(request).digest("hex"),
  ].join("\n");
  const hmac = (k: crypto.BinaryLike, data: string) => crypto.createHmac("sha256", k).update(data).digest();
  const signingKey = [day, s3.region, "s3", "aws4_request"].reduce<crypto.BinaryLike>(hmac, `AWS4${s3.secret}`);
  const signature = crypto.createHmac("sha256", signingKey).update(toSign).digest("hex");
  return `${base.protocol}//${base.host}${pathname}?${query}&X-Amz-Signature=${signature}`;
}

type S3Read = Pick<DataBackupStorage, "endpoint" | "bucket" | "region" | "accessKeyId" | "secret">;

/** An object's size, from a one-byte ranged read (a signed link allows GET only). */
export async function s3ObjectSize(s3: S3Read, key: string, fetchFn: typeof fetch = fetch): Promise<number> {
  const res = await fetchFn(presignGet(s3, key, 300), { headers: { range: "bytes=0-0", "accept-encoding": "identity" } });
  await res.body?.cancel().catch(() => undefined);
  const total = Number(/\/(\d+)$/.exec(res.headers.get("content-range") ?? "")?.[1]);
  if (res.status !== 206 || !Number.isFinite(total) || total <= 0) {
    throw new Error(`the bucket would not give ${key.split("/").pop()} (HTTP ${res.status})`);
  }
  return total;
}

/**
 * Read an object from first byte to last, as it arrives. A bucket that
 * ends a response early (4everland does, a few percent of the time on a
 * large object, and a browser's own download cannot pick up from there) is
 * asked again from the byte the read stopped at; six attempts in a row
 * that bring nothing fail it.
 */
export async function* s3ObjectStream(
  s3: S3Read,
  key: string,
  size: number,
  deps: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {},
): AsyncGenerator<Uint8Array> {
  const fetchFn = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let offset = 0;
  let empty = 0;
  while (offset < size) {
    const before = offset;
    let why = "";
    try {
      const res = await fetchFn(presignGet(s3, key, 900), {
        headers: { range: `bytes=${offset}-`, "accept-encoding": "identity" },
      });
      if (res.status !== 206 || !res.body) {
        await res.body?.cancel().catch(() => undefined);
        why = `HTTP ${res.status}`;
      } else {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          // never more than the size promised in the response's headers
          const part = offset + chunk.length > size ? chunk.subarray(0, size - offset) : chunk;
          offset += part.length;
          yield part;
          if (offset >= size) break;
        }
      }
    } catch (e) {
      why = String(e instanceof Error ? e.message : e).slice(0, 160);
    }
    if (offset >= size) return;
    empty = offset > before ? 0 : empty + 1;
    if (empty >= 6) {
      throw new Error(`${key.split("/").pop()} stopped at byte ${offset} of ${size} and would not continue${why ? `: ${why}` : ""}`);
    }
    await sleep(empty * 1000);
  }
}

export interface DataBackupDownload {
  name: string;
  /** the object's key in the bucket */
  key: string;
  /** reads the encrypted object, with no credentials, until expiresAt */
  url: string;
  expiresAt: string;
  /** sha256 of the encrypted file as it was uploaded, when the record has one */
  sha256: string | null;
}

/** A download link for a recorded backup's (encrypted) object. */
export function dataBackupDownload(
  db: ConductorDb,
  launchId: string,
  spec: LaunchSpec,
  secretsDir: string,
  name: string,
  now = new Date(),
): DataBackupDownload {
  if (!BACKUP_NAME.test(name)) throw new Error(`not a chain-data backup name: ${name}`);
  const record = dataBackups(db, launchId).find((r) => r.name === name);
  if (!record) throw new Error(`no backup named ${name} is recorded for this fleet`);
  const storage = dataBackupStorage(spec, secretsDir);
  if (!storage) throw new Error("this fleet has no backup bucket");
  return {
    name,
    key: `${storage.prefix}/${name}`,
    url: presignGet(storage, `${storage.prefix}/${name}`, DOWNLOAD_LINK_SECS, now),
    expiresAt: new Date(now.getTime() + DOWNLOAD_LINK_SECS * 1000).toISOString(),
    sha256: record.sha256 ?? null,
  };
}

async function removeObject(
  services: Pick<Services, "ssh">,
  secretsDir: string,
  storage: DataBackupStorage,
  target: SshTarget,
  name: string,
): Promise<void> {
  await uploadTextVia(services, secretsDir, target, "/tmp/sd-rm.env", envFile({ ...s3Env(storage), NAME: name }));
  const res = await services.ssh.exec(
    target,
    `. /tmp/sd-rm.env && rm -f /tmp/sd-rm.env && ` +
      `{ out=$(s5cmd --endpoint-url "$S3_ENDPOINT" rm "s3://$S3_BUCKET/$S3_PREFIX/$NAME" 2>&1); rc=$?; ` +
      `if [ $rc -eq 0 ] || echo "$out" | grep -qi "no object found"; then echo removed; else echo "$out"; fi; }`,
  );
  if (!res.stdout.includes("removed")) throw new Error(`could not delete ${name} from the bucket: ${res.stdout.trim().slice(0, 300)}`);
}

/** Which node to copy: never a validator; a sentry other than the serving one (sentry-0 unless the fleet switched) when there is one. */
export function backupSource(rows: FleetComponentRow[], serving = "sentry-0"): FleetComponentRow | undefined {
  const sentries = rows
    .filter((r) => r.key.startsWith("sentry-") && r.state === "active" && r.ssh_host)
    .sort((a, b) => Number(b.key.split("-")[1]) - Number(a.key.split("-")[1]));
  return sentries.find((r) => r.key !== serving) ?? sentries[0];
}

/** A shell file of exported variables, values single-quoted. */
export function envFile(vars: Record<string, string>): string {
  return Object.entries(vars)
    .map(([k, v]) => `export ${k}='${v.replace(/'/g, `'\\''`)}'`)
    .join("\n") + "\n";
}

export function s3Env(storage: DataBackupStorage): Record<string, string> {
  return {
    AWS_ACCESS_KEY_ID: storage.accessKeyId,
    AWS_SECRET_ACCESS_KEY: storage.secret,
    AWS_REGION: storage.region,
    S3_ENDPOINT: storage.endpoint,
    S3_BUCKET: storage.bucket,
    S3_PREFIX: storage.prefix,
  };
}

/**
 * `failed_stages "${PIPESTATUS[@]}" -- name...`: log which stages of the
 * pipeline that just ran failed, and whether a signal killed one (a stage
 * that dies to SIGKILL prints nothing of its own). Call it first thing after
 * the pipeline, before anything else replaces PIPESTATUS.
 */
const FAILED_STAGES_FN = `failed_stages() {
  local rc=() out="" i=0 c stage
  while [ "$1" != -- ]; do rc+=("$1"); shift; done; shift
  for stage in "$@"; do
    c=\${rc[$i]:-?}; i=$((i + 1))
    [ "$c" = 0 ] && continue
    if [ "$c" -gt 128 ] 2>/dev/null; then c="$c (SIG$(kill -l $((c - 128))))"; fi
    out="$out $stage=$c"
  done
  echo "failed stages:\${out:- none reported}" >> $LOG
}`;

/** The smallest upload part, in MiB (s5cmd holds two in memory). */
export const MIN_PART_MB = 32;
/** Parts a data directory's upload is sized for: S3's limit is 10,000, the rest is margin. */
export const UPLOAD_PARTS = 8000;

/** Upload the backup: data dir → zstd → age → S3, then the manifest and pruning. Detached. */
export const BACKUP_SCRIPT = `#!/bin/bash
# sd-data-backup (launcher data-backup op)
set -o pipefail
. /tmp/sd-backup.env && rm -f /tmp/sd-backup.env
ST=/tmp/sd-backup.status; LOG=/tmp/sd-backup.log
echo $$ > /tmp/sd-backup.pid; echo running > $ST; : > $LOG; rm -f /tmp/sd-backup.sha
# every stage's errors go to the log: the script runs detached with stderr
# on /dev/null, so a zstd, age or tee failure used to leave an empty log
# (2026-10-30: sentry-1's upload failed as a bare "sd-backup failed")
exec 2>>$LOG
${FAILED_STAGES_FN}
S5="s5cmd --endpoint-url $S3_ENDPOINT"
# S3 takes at most 10,000 parts an object, so 32 MiB parts end at 320 GB and
# a larger upload fails at its very end. The parts grow with the data
# directory instead, sized for it to fit in ${UPLOAD_PARTS} of them (the stream is
# compressed, so it is smaller than the directory); two are held in memory.
MB=$(du -sm ${NODE_HOME}/data 2>/dev/null | cut -f1)
PART=$(( \${MB:-0} / ${UPLOAD_PARTS} + 1 )); [ "$PART" -lt ${MIN_PART_MB} ] && PART=${MIN_PART_MB}
echo "part size $PART MiB for \${MB:-?} MB of data" >> $LOG
# the hash of exactly what was uploaded: the verify step compares the
# bucket's copy against it to tell a corrupted upload from a broken stream
if tar -C ${NODE_HOME} -cf - data | zstd -q -T0 -3 | age -r "$AGE_RECIPIENT" \\
     | tee >(sha256sum | cut -d' ' -f1 > /tmp/sd-backup.sha) \\
     | $S5 pipe --concurrency 2 --part-size $PART "s3://$S3_BUCKET/$S3_PREFIX/$NAME" >>$LOG 2>&1; then
  echo done > $ST
else
  failed_stages "\${PIPESTATUS[@]}" -- tar zstd age tee s5cmd
  echo failed > $ST
fi
`;

/**
 * Download an object in 64 MiB ranges, each checked for its length and
 * retried, refusing to go on rather than ending early: \`s5cmd cat\` against
 * 4everland stops at a random point without an error (2026-10-05: reads of
 * one intact 1.4 GB object ended after 419 MB and 206 MB, \`aws s3 cp\` read
 * all of it), which is what failed every backup check and the first live
 * restore. curl signs the requests itself (--aws-sigv4, curl 7.75+). Path
 * style, as s5cmd uses with a custom endpoint.
 */
export const S3GET_FN = `# s3get KEY: stream s3://$S3_BUCKET/KEY to stdout in checked ranges (s5cmd
# cat ends early without an error on 4everland). Needs AWS_* and S3_ENDPOINT.
s3get() {
  local url="\${S3_ENDPOINT%/}/$S3_BUCKET/$1" size off=0 end n tries chunk=67108864 part=/tmp/.s3get.$$
  # the key reaches curl on a pipe, never on its command line (ps)
  local sig=(--aws-sigv4 "aws:amz:\${AWS_REGION:-us-east-1}:s3")
  s3cred() { printf 'user = "%s:%s"\\n' "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY"; }
  size=$(s3cred | curl -K - -sfI "\${sig[@]}" "$url" | tr -d '\\r' | awk 'tolower($1)=="content-length:"{print $2}')
  # a missing key can answer with a length of 0: no backup is empty
  [ "\${size:-0}" -gt 0 ] 2>/dev/null || { echo "s3get: $1 is missing or empty" >&2; return 1; }
  while [ "$off" -lt "$size" ]; do
    end=$(( off + chunk - 1 )); [ "$end" -ge "$size" ] && end=$(( size - 1 ))
    for tries in 1 2 3 4 5 6; do
      if s3cred | curl -K - -sf --max-time 600 "\${sig[@]}" -H "Range: bytes=$off-$end" -o "$part" "$url" \\
         && n=$(wc -c < "$part") && [ "$n" -eq $(( end - off + 1 )) ]; then break; fi
      [ "$tries" -eq 6 ] && { rm -f "$part"; echo "s3get: bytes $off-$end of $1 would not download" >&2; return 1; }
      sleep $(( tries * 5 ))
    done
    cat "$part" || { rm -f "$part"; return 1; }
    off=$(( end + 1 ))
  done
  rm -f "$part"
}
`;

/**
 * Read a just-uploaded backup back and unpack it to nowhere (every age chunk
 * is authenticated, zstd checks its frames, tar walks every entry); only
 * then does it become latest.json and older ones get pruned. On a failure,
 * the hash of what the bucket returns goes to /tmp/sd-verify.readback.
 * Runs on the released node: the node keeps serving meanwhile. Detached.
 */
export const VERIFY_SCRIPT = `#!/bin/bash
# sd-data-verify (launcher data-backup op)
set -o pipefail
. /tmp/sd-verify.env && rm -f /tmp/sd-verify.env
ST=/tmp/sd-verify.status; LOG=/tmp/sd-verify.log; KEY=/tmp/sd-verify.age
echo $$ > /tmp/sd-verify.pid; echo running > $ST; : > $LOG; rm -f /tmp/sd-verify.readback
S5="s5cmd --endpoint-url $S3_ENDPOINT"
OBJ="s3://$S3_BUCKET/$S3_PREFIX/$NAME"
${S3GET_FN}
${FAILED_STAGES_FN}
if s3get "$S3_PREFIX/$NAME" 2>>$LOG | age -d -i $KEY 2>>$LOG | zstd -dq 2>>$LOG | tar -tf - >/dev/null 2>>$LOG; then
  rm -f $KEY
  # a kept copy is not the latest backup and displaces none: the rolling pair
  # is the data-* objects, and kept copies carry another prefix
  if [ -z "$KEPT" ]; then
    printf '%s' "$MANIFEST" | $S5 pipe "s3://$S3_BUCKET/$S3_PREFIX/latest.json" >>$LOG 2>&1
    $S5 ls "s3://$S3_BUCKET/$S3_PREFIX/data-*" 2>>$LOG | awk '{print $NF}' | sed 's|.*/||' | sort \\
      | awk -v k=$KEEP '{a[NR]=$0} END {for (i = 1; i <= NR - k; i++) print a[i]}' \\
      | while read -r old; do $S5 rm "s3://$S3_BUCKET/$S3_PREFIX/$old" >>$LOG 2>&1; done
  fi
  echo done > $ST
else
  failed_stages "\${PIPESTATUS[@]}" -- s3get age zstd tar
  rm -f $KEY
  s3get "$S3_PREFIX/$NAME" 2>>$LOG | sha256sum | cut -d' ' -f1 > /tmp/sd-verify.readback
  echo failed > $ST
fi
`;

/** Restore a backup into an empty home's data dir, keeping the node's own signing watermark. Detached. */
export const RESTORE_SCRIPT = `#!/bin/bash
# sd-data-restore (launcher relaunch)
set -o pipefail
. /tmp/sd-restore.env && rm -f /tmp/sd-restore.env
ST=/tmp/sd-restore.status; LOG=/tmp/sd-restore.log; H=${NODE_HOME}; KEY=/tmp/sd-restore.age
echo $$ > /tmp/sd-restore.pid; echo running > $ST; : > $LOG
S5="s5cmd --endpoint-url $S3_ENDPOINT"
rm -rf $H/data.restore && mkdir -p $H/data.restore
# a swap a killed run left half done: put the old data back
[ -d $H/data ] || { [ -d $H/data.old ] && mv $H/data.old $H/data; }
rm -rf $H/data.old
${S3GET_FN}
if s3get "$S3_PREFIX/$NAME" 2>>$LOG | age -d -i $KEY | zstd -dq \\
     | tar -C $H/data.restore -xf - 2>>$LOG; then
  rm -f $KEY
  # never swap under a running node: a held node keeps its hold past the
  # swap, and one that started anyway (the hold ran out) keeps its data
  [ -f ${HOLD_FILE} ] && echo $(( $(date +%s) + ${HOLD_SECS} )) > ${HOLD_FILE}
  if [ "$(${NODE_RUNNING_PROBE})" = yes ]; then
    echo "the node started during the restore: its data was left as it was" >>$LOG
    rm -rf $H/data.restore; echo failed > $ST; exit 0
  fi
  # the backup is another node's: keep this node's own watermark, and none
  # of the source's consensus WAL
  if [ -f $H/data/priv_validator_state.json ]; then
    cp $H/data/priv_validator_state.json $H/data.restore/data/priv_validator_state.json
  fi
  rm -rf $H/data.restore/data/cs.wal
  [ -d $H/data ] && mv $H/data $H/data.old
  if ! mv $H/data.restore/data $H/data; then
    [ -d $H/data.old ] && mv $H/data.old $H/data
    rm -rf $H/data.restore; echo failed > $ST; exit 0
  fi
  rm -rf $H/data.old $H/data.restore
  echo done > $ST
else
  rm -f $KEY; rm -rf $H/data.restore
  echo failed > $ST
fi
`;

/**
 * Upload a text file to a node through a local temp file (the secret never
 * touches a command line). Written plain, never with writeSecretFile: under
 * LAUNCHER_SECRET that encrypts, and the node would receive ciphertext. The
 * file lives only for the upload, in the secrets directory (mode 0700).
 */
async function uploadText(ctx: StepCtx, target: SshTarget, remote: string, text: string): Promise<void> {
  await uploadTextVia(ctx.services, ctx.dirs.secrets, target, remote, text);
}

async function uploadTextVia(
  services: Pick<Services, "ssh">,
  secretsDir: string,
  target: SshTarget,
  remote: string,
  text: string,
): Promise<void> {
  const local = path.join(secretsDir, `.upload-${path.basename(remote)}-${process.pid}`);
  fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(local, text, { mode: 0o600 });
  try {
    await services.ssh.upload(target, local, remote);
  } finally {
    fs.rmSync(local, { force: true });
  }
}

export const TOOLS_PROBE =
  `for t in s5cmd age zstd; do command -v $t >/dev/null || echo "missing $t"; done; ` +
  `grep -q launcher-hold /usr/local/bin/entrypoint_ssh.sh 2>/dev/null || echo "missing hold"`;

/** How long a copy may run before it is given up (a stuck upload keeps the node held). */
export const MAX_COPY_SECS = 12 * 3600;
/** A restore whose data stopped growing this long is given up. */
const RESTORE_STALL_SECS = 20 * 60;
/** Consecutive failed polls (15s apart) before the launcher stops waiting on a node. */
const MAX_POLL_ERRORS = 20;
/**
 * A backup copy that read nothing new for this long is given up: 2026-10-12
 * a devnet upload sat for over 15 minutes with tar stopped at 33 MB (the
 * uploader hung on a part, holding up the pipe) while the script stayed
 * alive, which the watch would have waited on for 12 hours.
 */
export const UPLOAD_STALL_SECS = 10 * 60;

/**
 * "<MB read> <seconds running>" for the tar a launcher script runs as a
 * direct child (the backup's tar reading the data dir, the check's tar
 * walking the unpacked stream), from /proc: reads served from the page
 * cache count too, and the age lets a re-attached watch (a conductor
 * restart) still work out the pace of the whole copy. Prints nothing once
 * tar has exited.
 */
export const tarProgressCmd = (script: string) =>
  `p=$(cat /tmp/${script}.pid 2>/dev/null); [ -n "$p" ] && for t in $(pgrep -x -P "$p" tar 2>/dev/null); do ` +
  `hz=$(getconf CLK_TCK 2>/dev/null || echo 100); up=$(cut -d' ' -f1 /proc/uptime); ` +
  `echo "$(awk '/^rchar:/ { print int($2 / 1048576) }' /proc/$t/io 2>/dev/null) ` +
  `$(awk -v up="$up" -v hz="$hz" '{ print int(up - $22 / hz) }' /proc/$t/stat 2>/dev/null)"; break; done; true`;

/**
 * Follows a script's tar against the size of the node's data dir, for the
 * step's progress: a share, a time left, and whether the read is waiting on
 * the network (tar stops while the uploader or the download catches up,
 * so a count that does not move between polls is usually that, not a hang).
 */
async function tarMeter(ctx: StepCtx, target: () => SshTarget, script: string) {
  // du counts disk blocks, so the read can end a little off it
  const totalMb =
    Number(
      (
        await ctx.services.ssh
          .exec(target(), `du -sm ${NODE_HOME}/data 2>/dev/null | cut -f1`)
          .catch(() => ({ stdout: "" }))
      ).stdout.trim(),
    ) || 0;
  let latest: { mb: number; secs: number } | undefined;
  let shown = -1;
  return {
    /** watchScript's progressMb */
    async sample(): Promise<number | null> {
      const out = (await ctx.services.ssh.exec(target(), tarProgressCmd(script))).stdout.trim();
      const m = /^(\d+) (\d+)$/.exec(out);
      if (!m) return null;
      latest = { mb: Number(m[1]), secs: Number(m[2]) };
      return latest.mb;
    },
    /** progress fields for the copy so far; `waiting` names what a pause waits on */
    fields(label: string, mb: number, waiting: string): Pick<FleetOpProgress, "label" | "percent" | "etaSeconds"> {
      if (mb <= 0) return { label };
      const done = totalMb > 0 ? Math.min(mb, totalMb) : mb;
      const still = mb === shown && done < totalMb;
      shown = mb;
      const of = totalMb > 0 ? ` of ${totalMb.toLocaleString("en-US")}` : "";
      // the pace over tar's whole run, not since this watch began
      const rate = latest && latest.secs > 0 ? latest.mb / latest.secs : 0;
      return {
        label: `${label} (${done.toLocaleString("en-US")}${of} MB${still ? `, ${waiting}` : ""})`,
        ...(totalMb > 0 ? { percent: Math.round((done / totalMb) * 1000) / 10 } : {}),
        ...(totalMb > done && rate > 0 ? { etaSeconds: Math.round((totalMb - done) / rate) } : {}),
      };
    },
  };
}

/**
 * Stop whatever an abandoned backup op left on its node (the copy, or the
 * check reading it back) and remove the hold so the node starts again.
 */
export const abandonBackupCmd = () =>
  `${stopScriptCmd("sd-verify", "rm -f /tmp/sd-verify.age")} >/dev/null; ` +
  stopScriptCmd("sd-backup", `rm -f ${HOLD_FILE}`);

/**
 * Start a detached launcher script (/tmp/<name>.sh) in its own session, so
 * its whole pipeline can be stopped, and wait for it to record its pid.
 */
export const startScriptCmd = (name: string) =>
  `rm -f /tmp/${name}.pid /tmp/${name}.status; ` +
  `$(command -v setsid) nohup bash /tmp/${name}.sh >/dev/null 2>&1 < /dev/null & ` +
  `for i in 1 2 3 4 5 6 7 8 9 10; do [ -f /tmp/${name}.pid ] && break; sleep 1; done`;

/**
 * "<status> <alive|dead>" for a launcher script. Status and pid live in
 * /tmp, which a container restart empties: a script that died with its
 * container reads "none dead".
 */
export const scriptStateCmd = (name: string) =>
  `s=$(cat /tmp/${name}.status 2>/dev/null); p=$(cat /tmp/${name}.pid 2>/dev/null); ` +
  `a=dead; [ -n "$p" ] && kill -0 "$p" 2>/dev/null && a=alive; echo "\${s:-none} $a"`;

async function scriptState(ctx: StepCtx, target: SshTarget, name: string): Promise<{ status: string; alive: boolean }> {
  return scriptStateVia(async (cmd) => (await ctx.services.ssh.exec(target, cmd)).stdout, name);
}

/** scriptState through any way into the container (SSH, lease-shell). */
export async function scriptStateVia(
  exec: (cmd: string) => Promise<string>,
  name: string,
): Promise<{ status: string; alive: boolean }> {
  const [status = "none", alive] = (await exec(scriptStateCmd(name))).trim().split(/\s+/);
  return { status, alive: alive === "alive" };
}

/** Stop a launcher script and its whole pipeline (its session), then run `cleanup`; prints "stopped". */
export const stopScriptCmd = (name: string, cleanup = "") =>
  `p=$(cat /tmp/${name}.pid 2>/dev/null); if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then ` +
  `kill -TERM -- -"$p" 2>/dev/null || { pkill -TERM -P "$p"; kill -TERM "$p"; }; ` +
  `for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$p" 2>/dev/null || break; sleep 1; done; ` +
  `kill -KILL -- -"$p" 2>/dev/null; kill -KILL "$p" 2>/dev/null; sleep 1; fi; ` +
  `echo failed > /tmp/${name}.status; ${cleanup ? `${cleanup}; ` : ""}echo stopped`;

/**
 * Stop a launcher script and everything it started, then run `cleanup`.
 * True once it is confirmed gone; false when the node could not be reached.
 */
async function stopScript(ctx: StepCtx, target: SshTarget, name: string, cleanup = ""): Promise<boolean> {
  const cmd = stopScriptCmd(name, cleanup);
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await ctx.services.ssh.exec(target, cmd).catch(() => null);
    if (res?.stdout.includes("stopped")) return true;
    await ctx.services.sleep(10_000);
  }
  return false;
}

/**
 * Wait for a launcher script to finish. Returns null when it is done, or
 * why it is not: it failed, died (its container restarted), ran past
 * `maxSecs`, stopped making progress, or the node stopped answering. The
 * caller stops the script on anything but null.
 */
async function watchScript(
  ctx: StepCtx,
  target: () => SshTarget,
  name: string,
  opts: WatchOpts,
): Promise<string | null> {
  return watchScriptVia(ctx, async (cmd) => (await ctx.services.ssh.exec(target(), cmd)).stdout, name, opts);
}

interface WatchOpts {
  maxSecs: number;
  progressMb?: () => Promise<number | null>;
  stallSecs?: number;
  tick?: (secs: number, mb: number) => Promise<void> | void;
}

/** watchScript through any way into the container (SSH, lease-shell). */
export async function watchScriptVia(
  ctx: StepCtx,
  exec: (cmd: string) => Promise<string>,
  name: string,
  opts: WatchOpts,
): Promise<string | null> {
  const started = Date.now();
  let errors = 0;
  let mb = 0;
  let grewAt = Date.now();
  for (;;) {
    await ctx.services.sleep(15_000);
    const secs = Math.round((Date.now() - started) / 1000);
    try {
      const { status, alive } = await scriptStateVia(exec, name);
      errors = 0;
      if (status === "done") return null;
      if (status === "failed") {
        const log = (await exec(`tail -n 15 /tmp/${name}.log 2>/dev/null || true`)).trim();
        return log || `${name} failed`;
      }
      if (!alive) return "the copy stopped without finishing (its container restarted?)";
      if (opts.progressMb) {
        const now = await opts.progressMb();
        // no measure right now (e.g. the read side has finished): not a stall
        if (now === null) grewAt = Date.now();
        else if (now > mb) {
          mb = now;
          grewAt = Date.now();
        } else if (opts.stallSecs && Date.now() - grewAt > opts.stallSecs * 1000) {
          return `no progress for ${Math.round(opts.stallSecs / 60)} minutes (stuck at ${mb} MB)`;
        }
      }
      await opts.tick?.(secs, mb);
    } catch (e) {
      if (++errors >= MAX_POLL_ERRORS) {
        return `the node stopped answering (${String(e instanceof Error ? e.message : e).slice(0, 160)})`;
      }
    }
    if (secs > opts.maxSecs) return `${STILL_RUNNING} ${Math.round(opts.maxSecs / 3600)} hours`;
  }
}

/** How watchScript's failure starts when the script ran past `maxSecs`. */
const STILL_RUNNING = "still running after";

/** Thrown when a restore had to be given up but its script could not be stopped. */
export class RestoreStillRunning extends Error {}

export interface DataBackupParams {
  /** the node copied; picked by backupSource at request time */
  source: string;
  auto?: boolean;
  /** Taken ahead of this validator's automatic relaunch, for it to restore
   *  (FleetService.freshBackupFirst): once per outage. */
  before?: string;
  /** Run ahead of the ops started earlier (buildSteps): the copy a stopped
   *  halt upgrade's validator is then moved from. */
  ahead?: boolean;
}

export function dataBackupSteps(opId: number, params: DataBackupParams, spec: LaunchSpec): StepDef[] {
  const p = (s: string) => `op${opId}:${s}`;
  const key = params.source;
  const target = (ctx: StepCtx) => rowTarget(ctx, componentRow(ctx, key));

  return [
    {
      name: p("prepare"),
      async run(ctx) {
        if (!dataBackupStorage(spec, ctx.dirs.secrets)) {
          throw new Error("this fleet has no mesh backup bucket: turn on the mesh backup first (chain data goes to the same bucket)");
        }
        const missing = (await ctx.services.ssh.exec(target(ctx), TOOLS_PROBE)).stdout.trim();
        if (missing) {
          throw new AwaitUser(
            p("prepare"),
            `${key}'s node image cannot take a chain-data backup (${missing.split("\n").join(", ")}): ` +
              "upgrade the fleet to a node image built with s5cmd, age, zstd and the launcher hold " +
              "(chain repo deploy/docker), then resume or abandon this backup.",
          );
        }
        // the height the copy will hold: the node's own, read while it runs
        return { height: await nodeHeight(ctx, target(ctx)) };
      },
    },
    holdStep(p, () => key),
    uploadStep(p, () => key, opId, spec, {
      height: (ctx) => ctx.output<{ height: number }>(p("prepare"))!.height,
    }),
    // the check keeps the node held and releases it itself (verifyStep)
    verifyStep(p, () => key, opId, spec),
  ];
}

/** A node's key, known only once the op runs when a step picks it (the pre-upgrade copy). */
type KeyOf = (ctx: StepCtx) => string;

interface UploadOpts {
  /** the height the copy holds when the hold did not record one */
  height: (ctx: StepCtx) => number;
  /** set to keep the copy outside the rolling pair, with the reason */
  kept?: (ctx: StepCtx) => string | undefined;
}

/** Copy the held node's data directory to the bucket; the check follows (verifyStep). */
function uploadStep(p: (s: string) => string, keyOf: KeyOf, opId: number, spec: LaunchSpec, opts: UploadOpts): StepDef {
  return {
    name: p("upload"),
    async run(ctx) {
      const key = keyOf(ctx);
      const target = (c: StepCtx) => rowTarget(c, componentRow(c, key));
      const refreshHold = (c: StepCtx) => refreshHoldOn(c, target(c));
      const kept = opts.kept?.(ctx);
      const storage = dataBackupStorage(spec, ctx.dirs.secrets)!;
      let height = opts.height(ctx);
      const keys = ctx.output<GenerateKeysOutput>("generate-keys")!;
      // a copy picked back up (a conductor restart) has no step output yet
      const pendingRecord = ctx.db.getSetting(`data-backup-pending:${ctx.launchId}`);
      let name =
        ctx.output<{ name?: string }>(p("upload"))?.name ??
        (pendingRecord ? (JSON.parse(pendingRecord) as DataBackupRecord).name : undefined);
      const state = await scriptState(ctx, target(ctx), "sd-backup");
      if (!(state.status === "done" || (state.status === "running" && state.alive))) {
        // a resumed copy (the last one failed and let the node start) must
        // stop it again: never copy a data directory that is changing. The
        // node has moved on since prepare (2026-10-12: a resume hours later
        // copied height 124488 under prepare's 96468; 2026-10-30: a retake
        // after a failed check recorded prepare's 344998 for later data),
        // so take the height the hold stopped it at.
        await ensureHeld(ctx, key);
        height = (await heldHeight(ctx, target(ctx))) || height;
        name = newBackupName(ctx.db, ctx.launchId, height, Date.now(), kept ? KEPT_PREFIX : "data");
        const genesisSha = fleetGenesisSha(ctx.dirs.node);
        const dataMb =
          Number(
            (
              await ctx.services.ssh
                .exec(target(ctx), `du -sm ${NODE_HOME}/data 2>/dev/null | cut -f1`)
                .catch(() => ({ stdout: "" }))
            ).stdout.trim(),
          ) || 0;
        const record: DataBackupRecord = {
          name,
          height,
          takenAt: new Date().toISOString(),
          from: key,
          ...(genesisSha ? { genesisSha } : {}),
          ...(kept ? { kept } : {}),
          ...(dataMb > 0 ? { dataMb } : {}),
        };
        await uploadText(
          ctx,
          target(ctx),
          "/tmp/sd-backup.env",
          envFile({
            ...s3Env(storage),
            AGE_RECIPIENT: keys.ageRecipient,
            NAME: name,
          }),
        );
        await uploadText(ctx, target(ctx), "/tmp/sd-backup.sh", BACKUP_SCRIPT);
        ctx.db.setSetting(`data-backup-pending:${ctx.launchId}`, JSON.stringify(record));
        await ctx.services.ssh.exec(target(ctx), startScriptCmd("sd-backup"));
      }
      const meter = await tarMeter(ctx, () => target(ctx), "sd-backup");
      const failure =
        state.status === "done"
          ? null
          : await watchScript(ctx, () => target(ctx), "sd-backup", {
              maxSecs: MAX_COPY_SECS,
              stallSecs: UPLOAD_STALL_SECS,
              progressMb: () => meter.sample(),
              // keep the node held while the copy runs, and say how far it has got
              tick: async (secs, mb) => {
                await refreshHold(ctx).catch(() => undefined);
                ctx.db.setFleetOpProgress(opId, {
                  ...meter.fields(`copying ${key}'s chain data to the bucket`, mb, "waiting on the upload"),
                  elapsedSeconds: secs,
                  updatedAt: new Date().toISOString(),
                });
              },
            });
      if (failure) {
        ctx.db.setFleetOpProgress(opId, null);
        ctx.db.deleteSetting(`data-backup-pending:${ctx.launchId}`);
        // never leave the node held for a failed copy, unless the copy may
        // still be reading its data (then the hold runs out by itself)
        const stopped = await stopScript(ctx, target(ctx), "sd-backup");
        if (stopped) await ctx.services.ssh.exec(target(ctx), `rm -f ${HOLD_FILE}`).catch(() => undefined);
        throw new AwaitUser(
          p("upload"),
          `the chain-data upload from ${key} failed (${
            stopped ? "the node is running again" : `the node could not be reached; it starts by itself within ${HOLD_SECS / 60} minutes`
          }):\n${failure}\n` + "Check the bucket and its credentials (the mesh backup's), then resume to try again.",
        );
      }
      const pending = ctx.db.getSetting(`data-backup-pending:${ctx.launchId}`);
      if (pending) {
        // the hash lands a moment after the upload ends (tee's reader)
        let sha = "";
        for (let i = 0; i < 5 && !/^[0-9a-f]{64}$/.test(sha); i++) {
          if (i > 0) await ctx.services.sleep(2000);
          sha = (await ctx.services.ssh.exec(target(ctx), "cat /tmp/sd-backup.sha 2>/dev/null || true")).stdout.trim();
        }
        const record = JSON.parse(pending) as DataBackupRecord;
        if (/^[0-9a-f]{64}$/.test(sha)) record.sha256 = sha;
        ctx.db.setSetting(`data-backup-pending:${ctx.launchId}`, JSON.stringify(record));
      }
      ctx.db.setFleetOpProgress(opId, null);
      return { name };
    },
  };
}

/**
 * How long the halt upgrade's pick holds its sentry before the copy starts
 * refreshing the hold itself: the rest of the fleet is swapped and seen
 * resuming in between. A hold that runs out is harmless there, because the
 * old binary only halts again at the upgrade height.
 */
export const PRE_UPGRADE_HOLD_SECS = 6 * 3600;

/**
 * The commands that stop a node that has halted for an upgrade under the
 * launcher hold, one at a time so each can wait for a boot window: the
 * height it halted below (a halted node answers no status query), the hold,
 * and the container restart the hold takes effect on.
 */
export function haltedHoldCommands(height: number): string[] {
  return [
    `echo ${height} > ${HELD_HEIGHT_FILE}`,
    `echo $(( $(date +%s) + ${PRE_UPGRADE_HOLD_SECS} )) > ${HOLD_FILE}`,
    "(sleep 1; kill -TERM 1) >/dev/null 2>&1 &",
  ];
}

/**
 * A file in the container's own filesystem, written once a node is held: a
 * container that no longer has it was re-created since, which under a hold
 * (no crash, no restart of ours) only a new manifest does.
 */
const PRESWAP_MARK = "/tmp/.launcher-preswap";

/**
 * Stop a node that dies at every boot under the launcher hold, so that its
 * provider will take a new image for it.
 *
 * A deployment with a persistent volume keeps its current container until
 * that one is healthy, and a node crash-looping on its image never is: the
 * provider accepts the new manifest and goes on restarting the old
 * container (seen live 2026-12-09: devnet sentry-1, on v1.1.3 over data the
 * v1.1.4 upgrade had migrated, took an upgrade to v1.1.4 and pulled v1.1.3
 * again each time). Held, the entrypoint does not start the node, the
 * container stays up, and the next manifest replaces it.
 *
 * `exec` runs one command on the node, retrying across its boot windows (the
 * shell answers only between a boot and the crash after it). Safe to call
 * again on a node already held.
 */
export async function holdFailingNode(
  ctx: StepCtx,
  key: string,
  exec: (command: string) => Promise<string>,
): Promise<void> {
  const target = () => nodeTarget(ctx, key);
  const marked = await ctx.services.ssh
    .exec(target(), `test -f ${PRESWAP_MARK} && echo marked || true`, { quick: true })
    .then((r) => r.stdout.trim() === "marked")
    .catch(() => false);
  if (marked && !(await nodeRunning(ctx, target()))) {
    await refreshHoldOn(ctx, target());
    return;
  }
  await exec(`echo $(( $(date +%s) + ${HOLD_SECS} )) > ${HOLD_FILE}`);
  await exec("(sleep 1; kill -TERM 1) >/dev/null 2>&1 &");
  await waitHeld(ctx, key);
  await ctx.services.ssh.exec(target(), `touch ${PRESWAP_MARK}`);
  ctx.log(`${key}: stopped under the launcher hold, so its provider can replace its container`);
}

/**
 * Wait for the provider to re-create a held node's container after a new
 * manifest: true once it answers without the mark holdFailingNode left,
 * false when it still has it after ten minutes (the provider has not started
 * the new manifest).
 */
export async function awaitRecreatedUnderHold(ctx: StepCtx, key: string): Promise<boolean> {
  for (let i = 0; i < 120; i++) {
    await ctx.services.sleep(5000);
    if (i % 6 === 5) await refreshSshEndpoints(ctx, [componentRow(ctx, key)]).catch(() => undefined);
    const out = await ctx.services.ssh
      .exec(nodeTarget(ctx, key), `test -f ${PRESWAP_MARK} && echo old || echo new`, { quick: true })
      .then((r) => r.stdout.trim())
      .catch(() => "");
    if (out === "new") return true;
    // keep it held while the provider gets to it
    if (out === "old" && i % 12 === 11) await refreshHoldOn(ctx, nodeTarget(ctx, key)).catch(() => undefined);
  }
  return false;
}

/** Remove the hold without waiting for the node: the caller watches it come up (or fail). */
export async function dropHold(ctx: StepCtx, key: string): Promise<void> {
  await ctx.services.ssh.exec(nodeTarget(ctx, key), `rm -f ${HOLD_FILE} ${PRESWAP_MARK}`);
}

/** Wait for a node restarted under the hold to answer with its node stopped. */
export async function waitHeld(ctx: StepCtx, key: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    await ctx.services.sleep(5000);
    if (i % 6 === 5) await refreshSshEndpoints(ctx, [componentRow(ctx, key)]).catch(() => undefined);
    const target = nodeTarget(ctx, key);
    const up = await ctx.services.ssh.exec(target, "true", { quick: true }).then(() => true).catch(() => false);
    if (up && !(await nodeRunning(ctx, target))) return;
  }
  throw new Error(`${key} did not come back stopped under the hold within 5 minutes`);
}

/**
 * The copy a halt upgrade keeps of the chain's state just before the new
 * binary runs: hold, upload and check of one sentry the upgrade left on the
 * old image, as steps of the upgrade op. The copy is recorded as kept (its
 * own name prefix, outside the rolling pair, never restored automatically)
 * and the sentry stays held when the check passes: the op swaps its image
 * and releases it. `source` returns nothing when no copy is taken, and every
 * step then does nothing.
 */
export function preUpgradeCopySteps(
  p: (s: string) => string,
  opId: number,
  spec: LaunchSpec,
  opts: { source: (ctx: StepCtx) => string | undefined; height: (ctx: StepCtx) => number; kept: (ctx: StepCtx) => string },
): StepDef[] {
  const keyOf: KeyOf = (ctx) => opts.source(ctx)!;
  const optional = (step: StepDef): StepDef => ({
    ...step,
    async run(ctx) {
      return opts.source(ctx) ? step.run(ctx) : { skipped: true };
    },
  });
  return [
    optional(holdStep(p, keyOf)),
    optional(uploadStep(p, keyOf, opId, spec, { height: opts.height, kept: opts.kept })),
    optional(verifyStep(p, keyOf, opId, spec, { partOfOp: true })),
  ];
}

/** Times a backup op takes the copy again after it failed its check, before it pauses. */
const VERIFY_ATTEMPTS = 2;
/** Times a check cut short is started again on the same copy, before the op pauses. */
const VERIFY_INTERRUPTIONS = 3;

/**
 * Read the uploaded backup back and unpack it end to end before recording
 * it: the first live restore (2026-10-05) found both devnet backups corrupt
 * mid-file, and nothing had noticed. A backup that fails is deleted from the
 * bucket and taken again once; a second failure pauses the op with what the
 * hashes say went wrong.
 *
 * The node stays held through the check, as through the upload, and is
 * released here. Unpacking the stream on the node's one CPU beside a running
 * node got the container stopped by its provider (2026-10-30, sentry-1 on
 * quanglong: SIGTERM from outside every few minutes under load, every check
 * cut short) while the held upload of the same size went through.
 *
 * A check cut short (its container restarted, or the node stopped
 * answering) says nothing about the copy, so it checks the same copy again
 * instead: counted as failures, those cut-short checks deleted two good
 * copies that day.
 */
function verifyStep(
  p: (s: string) => string,
  keyOf: KeyOf,
  opId: number,
  spec: LaunchSpec,
  /** partOfOp: the copy is one part of a longer op, which goes on with the
   *  node still held and closes itself */
  opts: { partOfOp?: boolean } = {},
): StepDef {
  const pendingKey = (ctx: StepCtx) => `data-backup-pending:${ctx.launchId}`;
  const attemptsKey = `data-backup-verify-failures:${opId}`;
  const interruptsKey = `data-backup-verify-interruptions:${opId}`;
  const retake = [p("hold"), p("upload")];
  return {
    name: p("verify"),
    async run(ctx) {
      const key = keyOf(ctx);
      const target = () => nodeTarget(ctx, key);
      const storage = dataBackupStorage(spec, ctx.dirs.secrets);
      const identity = ageIdentityAt(ctx.dirs.secrets);
      if (!storage || !identity) throw new Error("this fleet has no backup bucket or age key");
      const pending = ctx.db.getSetting(pendingKey(ctx));
      // resumed after the second failure: the failed copy is gone, take it again
      if (!pending) throw new RerunFrom(retake, "no uploaded backup is waiting to be checked");
      const record = JSON.parse(pending) as DataBackupRecord;
      const state = await scriptState(ctx, target(), "sd-verify");
      if (!(state.status === "done" || (state.status === "running" && state.alive))) {
        // already held after the upload; a resumed check (the node started
        // in between) stops it again
        await ensureHeld(ctx, key);
        await uploadText(ctx, target(), "/tmp/sd-verify.age", `${identity}\n`);
        await uploadText(
          ctx,
          target(),
          "/tmp/sd-verify.env",
          envFile({
            ...s3Env(storage),
            NAME: record.name,
            MANIFEST: JSON.stringify({ ...record, verified: true }),
            KEEP: String(DATA_BACKUP_KEEP),
            ...(record.kept ? { KEPT: "1" } : {}),
          }),
        );
        await uploadText(ctx, target(), "/tmp/sd-verify.sh", VERIFY_SCRIPT);
        await ctx.services.ssh.exec(target(), startScriptCmd("sd-verify"));
      }
      // the check unpacks the whole stream: as much as the data dir holds
      const meter = await tarMeter(ctx, target, "sd-verify");
      const failure =
        state.status === "done"
          ? null
          : await watchScript(ctx, target, "sd-verify", {
              maxSecs: MAX_COPY_SECS,
              progressMb: () => meter.sample(),
              tick: async (secs, mb) => {
                await refreshHoldOn(ctx, target()).catch(() => undefined);
                ctx.db.setFleetOpProgress(opId, {
                  ...meter.fields(
                    `reading the backup back from the bucket to check it (${key} stays stopped until then)`,
                    mb,
                    "waiting on the download",
                  ),
                  elapsedSeconds: secs,
                  updatedAt: new Date().toISOString(),
                });
              },
            });
      ctx.db.setFleetOpProgress(opId, null);
      if (!failure) {
        recordBackup(ctx.db, ctx.launchId, { ...record, verified: true });
        ctx.db.deleteSetting(pendingKey(ctx));
        ctx.db.deleteSetting(attemptsKey);
        ctx.db.deleteSetting(interruptsKey);
        if (opts.partOfOp) return { verified: true, name: record.name };
        await releaseNode(ctx, key);
        ctx.db.setFleetOpStatus(opId, "done");
        return { verified: true, name: record.name };
      }

      if (!failure.startsWith(STILL_RUNNING) && (await checkCutShort(ctx, target()))) {
        const interruptions = Number(ctx.db.getSetting(interruptsKey) ?? 0) + 1;
        ctx.db.setSetting(interruptsKey, String(interruptions));
        if (interruptions < VERIFY_INTERRUPTIONS) {
          // a check still running out of reach is watched again, not restarted
          throw new RerunFrom([], `the check of ${record.name} was cut short (${failure}); checking the same copy again`);
        }
        ctx.db.deleteSetting(interruptsKey);
        await stopScript(ctx, target(), "sd-verify", "rm -f /tmp/sd-verify.age").catch(() => false);
        await releaseNode(ctx, key).catch((e) => ctx.log(`${key}: ${e instanceof Error ? e.message : e}`));
        throw new AwaitUser(
          p("verify"),
          `The check of ${record.name} from ${key} was cut short ${interruptions} times before it finished ` +
            `(the last time, ${failure}). Nothing says the copy is bad, so it stays in the bucket, not yet ` +
            "recorded: resume to check it again, or abandon.",
        );
      }
      ctx.db.deleteSetting(interruptsKey);

      await stopScript(ctx, target(), "sd-verify", "rm -f /tmp/sd-verify.age");
      const readback = (await ctx.services.ssh.exec(target(), "cat /tmp/sd-verify.readback 2>/dev/null || true").catch(() => ({ stdout: "" }))).stdout.trim();
      const why =
        !record.sha256 || !/^[0-9a-f]{64}$/.test(readback)
          ? "it did not read back intact"
          : readback === record.sha256
            ? "the bucket returned exactly the bytes the node uploaded, and they do not decrypt: " +
              `${key} produced a broken stream (its host's memory or disk may be at fault)`
            : "the bucket returned different bytes than the node uploaded: the upload or the storage corrupted it";
      await removeObject(ctx.services, ctx.dirs.secrets, storage, target(), record.name).catch((e) =>
        ctx.log(`${record.name}: could not delete the failed backup: ${e instanceof Error ? e.message : e}`),
      );
      ctx.db.deleteSetting(pendingKey(ctx));
      // the next copy must start over, not read this one's status as done
      await ctx.services.ssh
        .exec(target(), "rm -f /tmp/sd-backup.status /tmp/sd-backup.pid /tmp/sd-backup.sha /tmp/sd-verify.status")
        .catch(() => undefined);
      const failures = Number(ctx.db.getSetting(attemptsKey) ?? 0) + 1;
      ctx.db.setSetting(attemptsKey, String(failures));
      ctx.log(`${record.name} failed its check (${why}); deleted from the bucket`);
      if (failures < VERIFY_ATTEMPTS) {
        // still held: the retake copies straight away
        throw new RerunFrom(retake, `the backup failed its check (${why}); taking it again`);
      }
      // never leave the node stopped while the op waits on the user
      await releaseNode(ctx, key).catch((e) => ctx.log(`${key}: ${e instanceof Error ? e.message : e}`));
      throw new AwaitUser(
        p("verify"),
        `The chain-data backup from ${key} failed its check ${failures} times and was deleted from the bucket ` +
          `each time. The last time, ${why}.\n${failure}\n` +
          "Resume to take it again (another sentry may do better: add one, then resume), or abandon.",
      );
    },
  };
}

/**
 * True when the check did not reach its end: the script is gone without
 * reporting (its container restarted), the node cannot be reached, or the
 * watch gave up on a node that stopped answering while the script ran on.
 * Only a check that ran to a failure is a failed check.
 */
async function checkCutShort(ctx: StepCtx, target: SshTarget): Promise<boolean> {
  const state = await scriptState(ctx, target, "sd-verify").catch(() => null);
  return !state || (state.status !== "failed" && state.status !== "done");
}

/** The node's latest block height, or 0 when it is not running (held) or does not answer. */
async function nodeHeight(ctx: StepCtx, target: SshTarget): Promise<number> {
  const status = await ctx.services.ssh
    .exec(target, "curl -s -m 5 localhost:26657/status")
    .catch(() => ({ stdout: "" }));
  return Number(/"latest_block_height":"(\d+)"/.exec(status.stdout)?.[1] ?? 0);
}

/** The height ensureHeld stopped the node at, or 0 when it did not record one. */
async function heldHeight(ctx: StepCtx, target: SshTarget): Promise<number> {
  const res = await ctx.services.ssh.exec(target, `cat ${HELD_HEIGHT_FILE} 2>/dev/null || true`).catch(() => ({ stdout: "" }));
  return Number(res.stdout.trim()) || 0;
}

const nodeTarget = (ctx: StepCtx, key: string) => rowTarget(ctx, componentRow(ctx, key));

async function nodeRunning(ctx: StepCtx, target: SshTarget): Promise<boolean> {
  const res = await ctx.services.ssh.exec(target, NODE_RUNNING_PROBE, { quick: true }).catch(() => ({ stdout: "" }));
  return res.stdout.trim() === "yes";
}

function refreshHoldOn(ctx: StepCtx, target: SshTarget) {
  return ctx.services.ssh.exec(target, `echo $(( $(date +%s) + ${HOLD_SECS} )) > ${HOLD_FILE}`);
}

/**
 * Stop a node for a data-directory operation: restart its container under
 * the launcher hold (PID 1 is the node; the container restarts, and the
 * entrypoint then leaves the node stopped). A node already held and stopped
 * is left as it is.
 */
async function ensureHeld(ctx: StepCtx, key: string): Promise<void> {
  const target = () => nodeTarget(ctx, key);
  const held = (await ctx.services.ssh.exec(target(), `test -f ${HOLD_FILE} && echo held || true`)).stdout.trim();
  if (held !== "held" || (await nodeRunning(ctx, target()))) {
    // a wait-mode container's PID 1 is a tail: restarting it would bring
    // back nothing that starts the node, so the hold cannot work there
    const pid1 = (await ctx.services.ssh.exec(target(), "cat /proc/1/comm 2>/dev/null || true")).stdout.trim();
    if (pid1 === "tail") {
      throw new Error(
        `${key} runs in wait mode (its node was started over SSH, not by the container), so the launcher hold ` +
          "cannot stop and restart it: relaunch or repair it first",
      );
    }
    const height = await nodeHeight(ctx, target());
    await ctx.services.ssh.exec(target(), height ? `echo ${height} > ${HELD_HEIGHT_FILE}` : `rm -f ${HELD_HEIGHT_FILE}`);
    await refreshHoldOn(ctx, target());
    await ctx.services.ssh.exec(target(), "(sleep 1; kill -TERM 1) >/dev/null 2>&1 &").catch(() => undefined);
  } else {
    await refreshHoldOn(ctx, target());
  }
  for (let i = 0; i < 60; i++) {
    await ctx.services.sleep(5000);
    if (i % 6 === 5) await refreshSshEndpoints(ctx, [componentRow(ctx, key)]).catch(() => undefined);
    const up = await ctx.services.ssh.exec(target(), "true", { quick: true }).then(() => true).catch(() => false);
    if (up && !(await nodeRunning(ctx, target()))) {
      ctx.log(`${key}: stopped under the launcher hold`);
      return;
    }
  }
  throw new Error(`${key} did not come back stopped under the hold within 5 minutes`);
}

function holdStep(p: (s: string) => string, keyOf: KeyOf): StepDef {
  return {
    name: p("hold"),
    async run(ctx) {
      await ensureHeld(ctx, keyOf(ctx));
      return { held: true };
    },
  };
}

/** Remove the hold and wait for the node: the entrypoint starts it within ~15s. */
export async function releaseNode(ctx: StepCtx, key: string): Promise<void> {
  const target = () => nodeTarget(ctx, key);
  await ctx.services.ssh.exec(target(), `rm -f ${HOLD_FILE}`);
  for (let i = 0; i < 36; i++) {
    if (await nodeRunning(ctx, target())) {
      ctx.log(`${key}: running again`);
      return;
    }
    await ctx.services.sleep(5000);
  }
  throw new Error(`${key} did not start after the hold was released: check its container log`);
}

/** Remove the hold; the entrypoint starts the node within ~15s. Closes the op. */
function releaseStep(p: (s: string) => string, key: string, opId: number): StepDef {
  return {
    name: p("release"),
    async run(ctx) {
      await releaseNode(ctx, key);
      ctx.db.setFleetOpStatus(opId, "done");
      return { running: true };
    },
  };
}

/**
 * Run the restore script on a stopped node (fresh volume, or `held` under
 * the launcher hold, which is renewed while it runs) and wait for it.
 * Returns the failure text, or null when the data is in place. A restore
 * given up is stopped first; when it cannot be, RestoreStillRunning is
 * thrown, and the node must not be started.
 */
async function runRestore(
  ctx: StepCtx,
  spec: LaunchSpec,
  key: string,
  target: SshTarget,
  record: DataBackupRecord,
  opts: { held?: boolean; progress?: (elapsedSeconds: number, mb: number) => void } = {},
): Promise<string | null> {
  const storage = dataBackupStorage(spec, ctx.dirs.secrets);
  const identity = ageIdentityAt(ctx.dirs.secrets);
  if (!storage || !identity) return "this fleet has no backup bucket or age key";
  const missing = (await ctx.services.ssh.exec(target, TOOLS_PROBE)).stdout.trim();
  if (/s5cmd|age|zstd/.test(missing)) return `the node image has no backup tools (${missing.split("\n").join(", ")})`;
  const state = await scriptState(ctx, target, "sd-restore");
  if (!(state.status === "running" && state.alive)) {
    // a resume after the hold ran out: stop the node again first
    if (opts.held) await ensureHeld(ctx, key);
    await uploadText(ctx, target, "/tmp/sd-restore.age", `${identity}\n`);
    await uploadText(ctx, target, "/tmp/sd-restore.env", envFile({ ...s3Env(storage), NAME: record.name }));
    await uploadText(ctx, target, "/tmp/sd-restore.sh", RESTORE_SCRIPT);
    try {
      await ctx.services.ssh.exec(target, startScriptCmd("sd-restore"));
    } catch (e) {
      await giveUpRestore(ctx, target, key);
      throw e;
    }
  }
  const failure = await watchScript(ctx, () => target, "sd-restore", {
    maxSecs: MAX_COPY_SECS,
    stallSecs: RESTORE_STALL_SECS,
    progressMb: async () =>
      Number((await ctx.services.ssh.exec(target, `du -sm ${NODE_HOME}/data.restore 2>/dev/null | cut -f1`)).stdout.trim()) || 0,
    tick: async (secs, mb) => {
      if (opts.held) await refreshHoldOn(ctx, target).catch(() => undefined);
      opts.progress?.(secs, mb);
    },
  });
  if (failure) await giveUpRestore(ctx, target, key);
  return failure;
}

/** Stop a restore and drop its partial copy, putting back old data a half-done swap moved aside. */
async function giveUpRestore(ctx: StepCtx, target: SshTarget, key: string): Promise<void> {
  const H = NODE_HOME;
  const stopped = await stopScript(
    ctx,
    target,
    "sd-restore",
    `rm -f /tmp/sd-restore.age /tmp/sd-restore.env; rm -rf ${H}/data.restore; ` +
      `if [ -d ${H}/data ]; then rm -rf ${H}/data.old; elif [ -d ${H}/data.old ]; then mv ${H}/data.old ${H}/data; fi`,
  );
  if (!stopped) {
    throw new RestoreStillRunning(
      `the chain-data restore on ${key} could not be stopped (the node does not answer); ` +
        "it may still be replacing the data, so the node was not started. Resume once the node answers again.",
    );
  }
}

/**
 * Where a restore into a fresh node is: the megabytes written so far, and
 * against the size the backup recorded (when it did) a share, a pace and a
 * time left. The pace is over the whole run, download pauses included.
 */
export function restoreProgress(key: string, record: DataBackupRecord, secs: number, mb: number): FleetOpProgress {
  const total = record.dataMb ?? 0;
  // du counts disk blocks, so the copy can end a little off the recorded size
  const done = total > 0 ? Math.min(mb, total) : mb;
  const of = total > 0 ? ` of ${total.toLocaleString("en-US")}` : "";
  const rate = secs > 0 ? mb / secs : 0;
  return {
    label:
      `restoring ${key}'s chain data from the backup at height ${record.height}` +
      (mb > 0 || total > 0 ? ` (${done.toLocaleString("en-US")}${of} MB)` : ""),
    ...(total > 0 ? { percent: Math.round((done / total) * 1000) / 10 } : {}),
    ...(total > done && rate > 0 ? { etaSeconds: Math.round((total - done) / rate) } : {}),
    elapsedSeconds: secs,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Restore the latest chain-data backup into a node's fresh home before its
 * first boot (relaunch, add-sentry, resize staging). Never fails the step:
 * without a backup, tools or a working bucket, the node syncs from its
 * peers as before.
 */
export async function restoreChainData(
  ctx: StepCtx,
  spec: LaunchSpec,
  key: string,
  target: SshTarget,
  /** the op this runs under: the copy is the long part of its configure
   *  step (20 minutes for 6 GB, seen live), so the op shows how far it is */
  opId?: number,
): Promise<{ restored: boolean; height?: number }> {
  if (!lastDataBackup(ctx.db, ctx.launchId) || !dataBackupStorage(spec, ctx.dirs.secrets)) return { restored: false };
  if (!autoRestoreEnabled(ctx.db, ctx.launchId)) {
    ctx.log(`${key}: automatic restore from backups is off for this fleet; syncing from peers`);
    return { restored: false };
  }
  const { record: latest, blocker } = latestRestorable(ctx.db, ctx.launchId, ctx.dirs.node);
  if (!latest) {
    ctx.log(`${key}: not restoring a chain-data backup (${blocker}); syncing from peers`);
    return { restored: false };
  }
  try {
    ctx.log(`${key}: restoring the chain-data backup taken at height ${latest.height} (${latest.name})`);
    let last = 0;
    // shown from the start: the first measure comes with the first poll
    if (opId) ctx.db.setFleetOpProgress(opId, restoreProgress(key, latest, 0, 0));
    const failure = await runRestore(ctx, spec, key, target, latest, {
      progress: (secs, mb) => {
        if (opId) ctx.db.setFleetOpProgress(opId, restoreProgress(key, latest, secs, mb));
        if (secs - last >= 120) {
          last = secs;
          ctx.log(`${key}: restoring chain data, ${mb} MB so far (${Math.round(secs / 60)} min)`);
        }
      },
    }).finally(() => {
      if (opId) ctx.db.setFleetOpProgress(opId, null);
    });
    if (failure) {
      ctx.log(`${key}: chain-data restore not used, syncing from peers instead: ${failure}`);
      return { restored: false };
    }
    ctx.log(`${key}: chain data restored to height ${latest.height}; it syncs the rest from its peers`);
    return { restored: true, height: latest.height };
  } catch (e) {
    // the restore may still be swapping the data: starting the node now
    // would run it on a directory that is being replaced
    if (e instanceof RestoreStillRunning) throw e;
    ctx.log(`${key}: chain-data restore skipped (${String(e instanceof Error ? e.message : e).slice(0, 200)}); syncing from peers`);
    return { restored: false };
  }
}

export interface DataRestoreParams {
  /** the node whose data is replaced in place */
  key: string;
  /** the backup restored (its name in the bucket) */
  name: string;
}

/**
 * Replace a running node's chain data with a backup, in place ("data-restore"
 * op): the cure for a node whose data went bad (an AppHash mismatch, a
 * corrupted store) without moving it. The node keeps its keys and its own
 * signing watermark; it syncs from the backup's height to the head after.
 */
export function dataRestoreSteps(opId: number, params: DataRestoreParams, spec: LaunchSpec): StepDef[] {
  const p = (s: string) => `op${opId}:${s}`;
  const { key } = params;
  return [
    holdStep(p, () => key),
    {
      name: p("restore"),
      async run(ctx) {
        const record = dataBackups(ctx.db, ctx.launchId).find((r) => r.name === params.name);
        if (!record) throw new Error(`no backup named ${params.name} is recorded for this fleet`);
        const failure = await runRestore(ctx, spec, key, nodeTarget(ctx, key), record, {
          held: true,
          progress: (secs, mb) =>
            ctx.db.setFleetOpProgress(opId, {
              label: `restoring ${key}'s chain data (${mb} MB written)`,
              elapsedSeconds: secs,
              updatedAt: new Date().toISOString(),
            }),
        });
        ctx.db.setFleetOpProgress(opId, null);
        if (failure) {
          throw new AwaitUser(
            p("restore"),
            `restoring ${record.name} into ${key} failed; its old data is untouched and it is still stopped ` +
              `under the hold (it starts by itself within ${HOLD_SECS / 60} minutes):\n${failure}\n` +
              "Resume to try again, or abandon the op to let the node start on its old data.",
          );
        }
        ctx.log(`${key}: data replaced with ${record.name} (height ${record.height})`);
        return { height: record.height };
      },
    },
    releaseStep(p, key, opId),
  ];
}
