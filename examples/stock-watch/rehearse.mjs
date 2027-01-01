// Disposable fixtures only. Never use self-generated controls as production evidence.
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { release } from './release.mjs';
import { DEMO_INPUT } from '../reconcile/check.mjs';

const dir = await mkdtemp(join(tmpdir(), 'nexus-rehearsal-'));
const now = () => Date.parse('2027-01-01T08:00:00Z');
const feed = 'synthetic';
const day = '2026-12-31';
const {before, after} = DEMO_INPUT;
async function save(period, csv, rows = 4) {
  const issued = (period === day ? '2027-01-01' : day) + 'T01:00:00.000Z';
  const digest = createHash('sha256').update(csv).digest('hex');
  await writeFile(join(dir, period+'.csv'), csv);
  await writeFile(join(dir, period+'.control'),
    ['stock-v1',feed,period,issued,rows,digest].join('\t')+'\n');
}
async function check(label, decision, action) {
  const {output} = await release([dir,feed,'10','0','--release'],now);
  console.log(label, output.decision, output.action, output.reasons.join(', '));
  if (output.decision !== decision || output.action !== action) process.exitCode = 1;
}
try {
  await save('2026-12-30',before);
  await save(day,after);
  await check('Missing product, both totals 100', 'review','hold');
  await save(day,before,5);
  await check('Expected five records, received four', 'blocked','hold');
  await save(day,'sku,stock\nK11,10\nC05,20\nB07,30\nA12,40');
  await check('Reordered records','pass','created');
  await check('Retry','pass','already_released');
} finally {
  await rm(dir,{recursive:true,force:true});
}
