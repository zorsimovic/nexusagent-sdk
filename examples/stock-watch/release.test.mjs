import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, rm, readdir, readFile, writeFile, mkdir, symlink, chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {release} from './release.mjs';

const clock = () => Date.parse('2027-01-01T08:00:00Z');
const old = '2026-12-30', day = '2026-12-31';
const first = 'sku,stock\nA12,40\nB07,30\nC05,20\nK11,10\n';
const reordered = 'stock,sku\n20,C05\n40,A12\n10,K11\n30,B07\n';
const swapped = 'sku,stock\nA12,40\nB07,30\nD09,20\nK11,10\n';
const file = 'store-1-' + day + '.json';
async function source(dir, period, csv, options = {}) {
  const issue = options.issue ?? (period === old ? day : '2027-01-01') + 'T01:00:00.000Z';
  const digest = createHash('sha256').update(csv).digest('hex');
  const record = ['stock-v1',options.feed ?? 'store-1',options.day ?? period,
    issue,options.rows ?? 4,options.digest ?? digest].join('\t');
  await writeFile(join(dir,period+'.csv'),csv);
  await writeFile(join(dir,period+'.control'),record+'\n');
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(),'stock-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  await source(dir,old,first);
  await source(dir,day,reordered);
  const args = [dir,'store-1','10','0','--release'];
  return {dir,args,run:()=>release(args,clock),out:join(dir,'releases')};
}
test('reordering passes, dry run has no output file, repeated local release is a no-op',async t=>{
  const {args,run,out} = await fixture(t);
  t.mock.method(globalThis,'fetch',()=>assert.fail('network disabled'));
  const dry = await release(args.slice(0,-1),clock);
  assert.equal(dry.output.decision,'preview');
  await assert.rejects(readdir(out),{code:'ENOENT'});
  const one = await run();
  assert.equal(one.output.action,'created');
  assert.equal((await run()).output.action,'already_released');
  assert.deepEqual(await readdir(out),[file]);
  const report = JSON.parse(await readFile(join(out,file),'utf8'));
  assert.equal(report.result.gross,'0');
  assert.equal(report.sources[1].rows,4);
  assert.doesNotMatch(JSON.stringify(report),/A12|C05/);
  assert.doesNotMatch(JSON.stringify(one),/store-1|sha256|A12/);
});
test('equal totals with a missing SKU trigger review even under a permissive gross limit',async t=>{
  const {dir,args,out} = await fixture(t);
  await source(dir,day,swapped);
  args[2]='100';
  const r=await release(args,clock);
  assert.equal(r.code,2);
  assert.deepEqual(r.output.reasons,['removed_limit']);
  await assert.rejects(readdir(out),{code:'ENOENT'});
});
test('an independent row count catches an omitted zero row and duplicate IDs block',async t=>{
  const {dir,run,out}=await fixture(t);
  await source(dir,day,first,{rows:5});
  assert.deepEqual((await run()).output.reasons,['row_count_mismatch']);
  await source(dir,day,first+'A12,40\n',{rows:5});
  assert.deepEqual((await run()).output.reasons,['invalid_stock_rows']);
  await assert.rejects(readdir(out),{code:'ENOENT'});
});
test('wrong feed, period, stale or future evidence, same-count substitution and missing controls block',async t=>{
  const {dir,run,out}=await fixture(t);
  for (const options of [{feed:'other'},{day:old},{issue:'2026-12-31T23:59:59.000Z'},
    {issue:'2027-01-01T06:00:00.001Z'},{issue:'2027-01-02T00:00:00.000Z'},
    {issue:'bad'},{rows:'4.0'},{digest:'0'.repeat(64)}]) {
    await source(dir,day,reordered,options);
    const r=await run();
    assert.equal(r.code,1);
    assert.equal(r.output.decision,'blocked');
  }
  await source(dir,day,reordered);
  await writeFile(join(dir,day+'.csv'),swapped);
  assert.deepEqual((await run()).output.reasons,['content_mismatch']);
  await rm(join(dir,old+'.control'));
  assert.equal((await run()).output.decision,'blocked');
  await assert.rejects(readdir(out),{code:'ENOENT'});
});
test('rules, data or receipt changes cannot overwrite an existing release',async t=>{
  const {args,dir,run,out}=await fixture(t);
  await run();
  const initial = await readFile(join(out,file),'utf8');
  args[2]='11';
  assert.deepEqual((await run()).output.reasons,['release_conflict']);
  args[2]='10';
  await source(dir,day,first.replace('40','41'));
  assert.equal((await run()).code,1);
  assert.equal(await readFile(join(out,file),'utf8'),initial);
  await writeFile(join(out,file),'{}');
  assert.equal((await run()).code,1);
});
test('reject unsafe storage, ambiguous flags, attempts to escape the feed and midnight rollover',async t=>{
  const {dir,args,out,run}=await fixture(t);
  for (const invalid of [[...args,'--release'],[dir,'../unsafe','10','0','--release'],
    [dir,'store-1','10','0','--send']]) assert.equal((await release(invalid,clock)).code,1);
  let n = 0;
  assert.equal((await release(args,()=>clock()+86400000*n++)).code,1);
  await symlink(dir,out);
  assert.equal((await run()).code,1);
  await rm(out);
  await mkdir(out);
  await chmod(out,0o755);
  assert.equal((await run()).code,1);
  assert.deepEqual(await readdir(out),[]);
});
test('32 concurrent attempts create exactly one release',async t=>{
  const {run,out}=await fixture(t);
  const results=await Promise.all(Array.from({length:32},run));
  const count=action=>results.filter(r=>r.output.action===action).length;
  assert.equal(count('created'),1);
  assert.equal(count('already_released'),31);
  assert.deepEqual(await readdir(out),[file]);
});

if (process.env.NEXUS_RELEASE_STRESS === '1') {
  test('10,000 retries produce zero new reports and preserve the original bytes',async t=>{
    const {run,out}=await fixture(t);
    let requests=0;
    t.mock.method(globalThis,'fetch',()=>{requests++;throw Error('network disabled');});
    assert.equal((await run()).output.action,'created');
    const original=await readFile(join(out,file));
    for(let i=0;i<500;i++){
      const batch=await Promise.all(Array.from({length:20},run));
      for(const result of batch) assert.equal(result.output.action,'already_released');
    }
    assert.equal(requests,0);
    assert.deepEqual(await readdir(out),[file]);
    assert.deepEqual(await readFile(join(out,file)),original);
  });
}

test('eight separate Node processes share one release across restarts',async t=>{
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const {fileURLToPath} = await import('node:url');
  const {args,out} = await fixture(t);
  const module = fileURLToPath(new URL('./release.mjs', import.meta.url));
  // Use the same fixed test clock in each independent worker.
  const script = "import {release} from './release.mjs';" +
    "const r=await release(process.argv.slice(1),()=>Date.parse('2027-01-01T08:00:00Z'));" +
    "console.log(r.output.action);process.exitCode=r.code;";
  const invoke = async () => (await promisify(execFile)(process.execPath,
    ['--input-type=module','-e',script,...args],{cwd:join(module,'..')})).stdout.trim();
  const actions = await Promise.all(Array.from({length:8},invoke));
  assert.equal(actions.filter(a=>a==='created').length,1);
  assert.equal(actions.filter(a=>a==='already_released').length,7);
  assert.equal(await invoke(),'already_released');
  assert.deepEqual(await readdir(out),[file]);
});

test('earlier date evidence is required too, and future controls within the window cannot pass',async t=>{
  const {dir,args,run} = await fixture(t);
  const early=await release(args,()=>Date.parse('2027-01-01T00:30:00Z'));
  assert.deepEqual(early.output.reasons,['outside_export_window']);
  await source(dir,old,first,{issue:'2026-12-30T12:00:00.000Z'});
  assert.deepEqual((await run()).output.reasons,['outside_export_window']);
});
