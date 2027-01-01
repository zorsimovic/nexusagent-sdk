// Offline, one local release per feed and completed UTC day. No delivery side effects.
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { compare, inspect, limits } from './core.mjs';
import { isEntry, readSnapshot } from './files.mjs';

const DAY = 86400000;
const schema = 'nexus.stock.release/v1';
const hash = value => createHash('sha256').update(value).digest('hex');
const date = ms => new Date(ms).toISOString().slice(0, 10);
const feedName = /^[a-z0-9][a-z0-9_-]{0,47}$/;
class Hold extends Error {}
function requireControl(condition, reason) {
  if (!condition) throw new Hold(reason);
}

// Exporters supply one control independently of the received copy.
// A strict, single-line format has no ambiguous duplicate JSON fields.
function verify(text, control, feed, day, now) {
  const fields = control.replace(/\r?\n$/, '').split('\t');
  const [format, source, period, issued, rows, digest] = fields;
  requireControl(fields.length === 6 && format === 'stock-v1' &&
    /^[1-9]\d{0,4}$/.test(rows) && Number(rows) <= 50000 && /^[0-9a-f]{64}$/.test(digest),
    'invalid_control');
  requireControl(source === feed && period === day, 'wrong_source_or_period');
  const close = Date.parse(day + 'T00:00:00Z') + DAY;
  const time = Date.parse(issued);
  requireControl(Number.isFinite(time) && new Date(time).toISOString() === issued &&
    time >= close && time <= close + 6 * 3600000 && time <= now, 'outside_export_window');
  let data;
  try { data = inspect(text, 'sku', 'stock'); }
  catch { throw new Hold('invalid_stock_rows'); }
  requireControl(data.size === Number(rows), 'row_count_mismatch');
  requireControl(hash(text) === digest, 'content_mismatch');
  return { data, evidence: { period, issued, rows: data.size, sha256: digest } };
}

async function snapshot(dir, feed, day, now, seen) {
  const path = join(dir, day);
  const control = await readSnapshot(path + '.control', 512, seen);
  const text = await readSnapshot(path + '.csv', 2 * 1024 * 1024, seen);
  return verify(text, control, feed, day, now);
}

async function syncDirectory(dir) {
  const handle = await open(dir, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

// A fully written file becomes visible at its final name in one no-replace link.
// A crash after linking can leave a hidden temp file but cannot free the slot.
async function issueOnce(dir, name, payload) {
  await mkdir(dir, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const info = await lstat(dir);
  requireControl(info.isDirectory() && !(info.mode & 0o077) &&
    info.uid === process.getuid(), 'unsafe_release_directory');
  await syncDirectory(join(dir, '..'));
  const target = join(dir, name);
  async function existing() {
    try {
      // Unlinking a temporary hard link may change ctime while a loser reads.
      // Compare the entire bounded, immutable receipt rather than its timestamps.
      const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        const expected = Buffer.from(payload);
        requireControl(stat.isFile() && stat.size === expected.length &&
          stat.uid === process.getuid() && !(stat.mode & 0o077), 'release_conflict');
        const bytes = Buffer.alloc(expected.length + 1);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        requireControl(bytesRead === expected.length &&
          bytes.subarray(0, bytesRead).equals(expected), 'release_conflict');
      } finally { await file.close(); }
      await syncDirectory(dir);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }
  if (await existing()) return false;
  const tmp = join(dir, '.' + randomUUID() + '.tmp');
  const out = await open(tmp, 'wx', 0o600);
  try {
    try {
      await out.writeFile(payload);
      await out.sync();
    } finally { await out.close(); }
    try { await link(tmp, target); }
    catch (error) {
      if (error.code === 'EEXIST' && await existing()) return false;
      throw error;
    }
    await syncDirectory(dir);
    return true;
  } finally { await unlink(tmp); }
}

export async function release(args, clock = Date.now) {
  let stage = 'arguments';
  try {
    const [dir, feed, gross, removed, mode] = args;
    requireControl((args.length === 4 || (args.length === 5 && mode === '--release')) &&
      typeof dir === 'string' && dir.length && typeof feed === 'string' && feedName.test(feed),
      'bad_arguments');
    const rules = limits(gross, removed);
    const now = clock(), day = date(now - DAY), seen = new Set();
    stage = 'source';
    const before = await snapshot(dir, feed, date(now - 2 * DAY), now, seen);
    const after = await snapshot(dir, feed, day, now, seen);
    const result = compare(before.data, after.data, rules);
    const base = { schema, period: day, decision: result.decision, reasons: result.reasons };
    if (result.decision === 'review') return {code: 2, output: {...base, action: 'hold'}};
    if (!mode) return {code: 0, output: {...base, decision: 'preview', action: 'none'}};

    stage = 'storage';
    requireControl(date(clock() - DAY) === day, 'period_changed');
    const report = { ...base, feed, rules, sources: [before.evidence, after.evidence], result };
    const payload = JSON.stringify(report) + '\n';
    const created = await issueOnce(join(dir, 'releases'), feed + '-' + day + '.json', payload);
    return {code: 0, output: {...base, action: created ? 'created' : 'already_released'}};
  } catch (error) {
    const reason = error instanceof Hold ? error.message : stage + '_error';
    return {code: 1, output: {schema, decision:'blocked', action:'hold', reasons:[reason]}};
  }
}

if (isEntry(import.meta.url)) {
  const {code, output} = await release(process.argv.slice(2));
  console.log(JSON.stringify(output));
  process.exitCode = code;
}
