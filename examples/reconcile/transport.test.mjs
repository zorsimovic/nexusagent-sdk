import {test} from 'node:test';
import assert from 'node:assert/strict';
import {runA2a,runMcp,runRest,EXPECTED_RESULT} from './check.mjs';

const base='http://127.0.0.1:1/';
const secret='synthetic-sensitive-material';
const envelope=(id,result)=>({jsonrpc:'2.0',id,result});
const init=envelope('nexus-reconcile-init',{protocolVersion:'2025-11-25'});
const response=envelope('nexus-reconcile-call',{structuredContent:EXPECTED_RESULT});
const notification=()=>new Response(null,{status:202});
const sse=text=>new Response(text,{headers:{'Content-Type':'text/event-stream; charset=UTF-8'}});
const data=value=>'data: '+JSON.stringify(value)+'\n\n';
const safe=error=>!String(error).includes(secret);

test('MCP accepts multiline SSE with progress, even if a notification follows the reply',async t=>{
  const note=data({jsonrpc:'2.0',method:'notifications/progress',params:{}});
  const answer=JSON.stringify(response,null,2).split('\n').map(line=>'data: '+line).join('\r\n');
  const bodies=[Response.json(init),notification(),sse(': comment\n\n'+note+answer+'\r\n\r\n'+note)];
  const mock=t.mock.method(globalThis,'fetch',async()=>bodies.shift());
  assert.deepEqual(await runMcp(base),EXPECTED_RESULT);
  assert.equal(mock.mock.callCount(),3);
});
test('MCP rejects a missing, repeated, mismatched or failed reply',async t=>{
  let bodies;
  t.mock.method(globalThis,'fetch',async()=>bodies.shift());
  for(const last of [sse('data: [DONE]\n\n'),sse(data(response)+data(response)),
    sse(data({...response,id:'wrong'})+data(response)),Response.json({...response,error:{message:secret}}),
    Response.json({...response,id:'other'}),Response.json({...response,jsonrpc:'1.0'}),
    Response.json({...response,result:{...response.result,isError:true}}),
    Response.json({...response,result:{...response.result,content:[{type:'text',text:'{"gross":"0"}'}]}})]){
    bodies=[Response.json(init),notification(),last];
    await assert.rejects(runMcp(base),safe);
    assert.equal(bodies.length,0);
  }
});
test('bad initialization cannot start a tool or submit an acknowledgement',async t=>{
  let body;
  const mock=t.mock.method(globalThis,'fetch',async()=>Response.json(body));
  for(const item of [{...init,id:null},{...init,error:{message:secret}},{...init,result:{protocolVersion:'wrong'}}]){
    body=item;
    await assert.rejects(runMcp(base),safe);
  }
  assert.equal(mock.mock.callCount(),3);
});
test('REST status and parse failures withhold arbitrary body and key text',async t=>{
  let body;
  t.mock.method(globalThis,'fetch',async()=>body);
  for(const item of [new Response(secret,{status:503}),new Response(secret,{headers:{'content-type':'application/json'}}),
      Response.json({...EXPECTED_RESULT,[secret]:true}),new Response('x'.repeat(262145))]){
    body=item;
    await assert.rejects(runRest(base),safe);
  }
});
test('A2A refuses wrong sender, unfinished task, mixed messages and RPC errors',async t=>{
  const parts=[{kind:'text',text:JSON.stringify(EXPECTED_RESULT)}];
  const ok=envelope('nexus-reconcile-a2a',{role:'agent',kind:'message',parts});
  let body;
  t.mock.method(globalThis,'fetch',async()=>Response.json(body));
  for(const reply of [{...ok,id:'other'},{...ok,error:{message:secret}},
    {...ok,result:{...ok.result,role:'user'}},{...ok,result:{status:{state:'failed',message:ok.result}}},
    {...ok,result:{...ok.result,artifacts:[{parts}]}}]){
    body=reply;
    await assert.rejects(runA2a(base),safe);
  }
});

function sessionInit(id) {
  return Response.json(init, { headers: id ? { 'mcp-session-id': id } : {} });
}
const expired = () => new Response(secret, {status:404});
for (const stage of ['notification','call']) {
  test('renews once after session 404 during ' + stage, async t => {
    const calls = [], logs = [];
    const queue = [sessionInit('old'), ...(stage === 'call' ? [notification()] : []), expired(),
      sessionInit('new'),notification(),Response.json(response)];
    t.mock.method(console,'error',line=>logs.push(line));
    t.mock.method(globalThis,'fetch',async (_,options)=>{
      calls.push([JSON.parse(options.body),options.headers['mcp-session-id']]);
      return queue.shift();
    });
    assert.deepEqual(await runMcp(base), EXPECTED_RESULT);
    assert.deepEqual(calls.map(c=>c[1]), [undefined,'old',...(stage === 'call' ? ['old'] : []),
      undefined,'new','new']);
    assert.equal(calls.at(-3)[0].method,'initialize');
    assert.equal(calls.at(-2)[0].method,'notifications/initialized');
    assert.equal(calls.at(-1)[0].params.name,'csv_reconcile');
    if (stage === 'call') assert.deepEqual(calls[2][0],calls.at(-1)[0]);
    assert.equal(logs.length,1);
    assert.doesNotMatch(logs[0],/old|new|synthetic-sensitive-material/);
  });
}
test('no replay on uncertain errors, sessionless 404, or repeated rejection',async t=>{
  let queue;
  t.mock.method(console,'error',()=>{});
  t.mock.method(globalThis,'fetch',async()=>{
    const item=queue.shift();
    if(item instanceof Error) throw item;
    return item;
  });
  for(const seq of [
    [expired()],
    [sessionInit(),notification(),expired()],
    ...[new Error(secret),new Response(null,{status:503}),new Response(null,{status:429}),
       Response.json({error:{code:404,message:secret}})].map(item=>[sessionInit('old'),notification(),item]),
    [sessionInit('old'),expired(),sessionInit('old')],
    [sessionInit('old'),expired(),sessionInit()],
    [sessionInit('old'),notification(),expired(),sessionInit('new'),notification(),expired()]
  ]) {
    queue = [...seq, new Error('unexpected replay')];
    await assert.rejects(runMcp(base),safe);
    assert.equal(queue.length,1);
  }
});
