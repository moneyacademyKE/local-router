import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, readFile, rm, open } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { MARKET_CHAINS } from '../../src/router/chains.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const area = await mkdtemp(join(tmpdir(), 'router-workerd-'));
const key = 'offline-fixture-key';
const model = 'cx/gpt-6.1-terra';
const peer = 'oai/gpt-6-luna';
const chains = Object.values(MARKET_CHAINS);
const probesPerBeat = 2 * chains.length;
let refused = false;
let failLead = false;
let probes = 0;
const calls = [];
const successfulBids = new Set();
const stub = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.headers.authorization !== `Bearer ${key}`) { res.writeHead(401).end('{}'); return; }
  if (req.url === '/v1/models') {
    res.end(JSON.stringify({ data: [model, peer].map(id => ({ id, pricing: { asks_in: [0.1], asks_out: [0.2, 0.25] } })) }));
    return;
  }
  if (req.url !== '/v1/chat/completions') { res.writeHead(404).end('{}'); return; }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks));
  if (![model, peer].includes(request.model) || !Number.isFinite(Number(req.headers['x-max-output-price']))) {
    res.writeHead(400).end('{}'); return;
  }
  if (request.max_tokens === 8) {
    probes++;
    if (refused && request.model === model) { res.writeHead(403).end('{}'); return; }
    successfulBids.add(req.headers['x-max-output-price']);
  } else {
    calls.push(request.model);
    if (failLead && request.model === model) { res.writeHead(503).end('{}'); return; }
    if (refused && request.model === model) { res.writeHead(403).end('{}'); return; }
  }
  const answer = 'loopback-ok';
  if (request.stream) {
    res.writeHead(200, {'content-type': 'text/event-stream'});
    res.end(`data: ${JSON.stringify({choices:[{index:0,delta:{role:'assistant',content:answer},finish_reason:null}]})}\n\ndata: [DONE]\n\n`);
  } else {
    res.end(JSON.stringify({id:'fixture',choices:[{index:0,message:{role:'assistant',content:answer},finish_reason:'stop'}]}));
  }
});
const listen = (server) => new Promise(resolve => server.listen(0,'127.0.0.1',()=>resolve(server.address().port)));
const stubPort = await listen(stub);
const claim = createServer();
const routerPort = await listen(claim);
await new Promise(resolve => claim.close(resolve));
const mockBase = `http://127.0.0.1:${stubPort}/v1`;
const base = `http://127.0.0.1:${routerPort}`;
const config = join(area,'wrangler.json');
const logPath = join(area,'runtime.log');
const persist = join(area,'state');
const main = join(area,'worker.mjs');
await writeFile(main, `import router from ${JSON.stringify(join(root,'src/worker.js'))};\nconst outgoing = globalThis.fetch;\nglobalThis.fetch = (input, init) => String(input) === 'https://models.fru.dev/api/boards/aa-intelligence'
  ? Promise.resolve(Response.json({ranking:[{name:'GPT-6 Luna',score:28}]}))
  : String(input).startsWith(${JSON.stringify(mockBase + '/')}) ? outgoing(input, init) : Promise.resolve(new Response(null, {status: 503}));\nexport default router;\n`);
await writeFile(config, JSON.stringify({name:'router-resilience-fixture', main, compatibility_date:'2026-05-01',
  vars:{INFERHUB_API_KEY:key, INFERHUB_BASE_URL:mockBase},
  d1_databases:[{binding:'ROUTING_DB',database_name:'router-resilience-fixture',database_id:'00000000-0000-4000-8000-000000000001',migrations_dir:join(root,'migrations')}]}));
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: area, XDG_CONFIG_HOME:area, CI:'true', WRANGLER_SEND_METRICS:'false', CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV:'false', NO_PROXY:'127.0.0.1,localhost' };
const wr = (...args) => ['--no-install','wrangler@4.163.0',...args,'--config',config];
const get = (path, init = {}) => fetch(base + path, {...init,signal:AbortSignal.timeout(7500)});
let dev, out;
try {
  const migration = spawnSync('bunx',wr('d1','migrations','apply','ROUTING_DB','--local','--persist-to',persist),{cwd:area,env,encoding:'utf8',timeout:18000});
  assert.equal(migration.status,0,`${migration.stdout}\n${migration.stderr}\n${migration.error || ''}`);
  // Synthetic history lives only in the temporary D1, never in the live ledger.
  const rows = Array.from({length: 5}, () => `('infered/auto','${model}','inferhub-auto',1,200,1000)`).join(',');
  const seed = spawnSync('bunx',wr('d1','execute','ROUTING_DB','--local','--persist-to',persist,'--command',
    `INSERT INTO routing_attempts (requested_model,model,provider,ok,status,latency_ms) VALUES ${rows}`),
    {cwd:area,env,encoding:'utf8',timeout:18000});
  assert.equal(seed.status,0,`${seed.stdout}\n${seed.stderr}\n${seed.error || ''}`);
  out = await open(logPath,'w');
  dev = spawn('bunx',wr('dev','--local','--ip','127.0.0.1','--port',String(routerPort),'--inspector-port','0','--test-scheduled','--persist-to',persist),{cwd:area,env,stdio:['ignore',out.fd,out.fd],detached:true});
  let live;
  for (let i=0;i<70;i++) {
    try { live=await get('/v1/health'); if (live.ok) break; } catch {}
    if (dev.exitCode !== null) break;
    await sleep(100);
  }
  assert.equal(live?.status,200,'process liveness');
  assert.equal((await live.json()).status,'healthy');
  let ready=await get('/v1/ready');
  assert.equal(ready.status,503,'migrated but empty D1');
  assert.equal((await ready.json()).reason,'market_snapshots_unready');
  assert.equal(probes,0);
  const bench = async () => {
    const r = await get('/__scheduled?cron=0%2C30+*+*+*+*');
    assert.equal(r.status,200,await r.text());
  };
  const until = async (check, message) => {
    for (let i = 0; i < 60; i++) {
      if (await check()) return;
      await sleep(75);
    }
    assert.fail(message);
  };
  const inspect = async chain => {
    const response = await get(`/v1/${chain.rowId}`);
    assert.equal(response.status, 200);
    return (await response.json()).models;
  };
  const measured = async (member, status) => {
    for (const chain of chains) {
      if (!(await inspect(chain)).some(m => m.modelId === member && m.quota?.status === status)) return false;
    }
    return true;
  };
  await bench();
  await until(() => measured(model, 'ok'), 'all chains persist the first measurement');
  assert.equal(probes, probesPerBeat);
  assert.deepEqual([...successfulBids].map(Number).sort((a, b) => a - b), chains.map(chain => chain.bid).sort((a, b) => a - b));
  ready=await get('/v1/ready');
  assert.equal(ready.status,200,'heartbeat produced all three books via D1');
  assert.equal(Object.keys((await ready.json()).chains).length,3);
  const chat = (stream) => get('/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({model:'infered/auto',stream,max_tokens:24,messages:[{role:'user',content:'offline fixture'}]})});
  const json = await chat(false);
  const j = await json.text();
  assert.equal(json.status,200,j);
  assert.equal(JSON.parse(j).choices[0].message.content,'loopback-ok');
  const sse = await chat(true);
  const s = await sse.text();
  assert.equal(sse.status,200,s);
  assert.match(s,/loopback-ok/);
  assert.equal(s.match(/\[DONE\]/g)?.length,1);
  assert.deepEqual(calls, [model, model], 'qualified lead served JSON and SSE');
  for (const chain of chains) {
    const book = await inspect(chain);
    assert.equal(book[0]?.primaryQualified, true);
    assert.deepEqual(book.slice(0, 2).map(m => m.modelId), [model, peer]);
  }
  failLead = true;
  const rescue = await chat(false);
  assert.equal(rescue.status, 200, await rescue.text());
  assert.deepEqual(calls.slice(2), [model, peer], 'a lead 503 tried Luna next');
  failLead = false;
  refused = true;
  await bench();
  await until(async () => {
    for (const chain of chains) {
      const book = await inspect(chain);
      if (book.some(m => m.modelId === model) || !book.some(m => m.modelId === peer)) return false;
    }
    return true;
  }, 'the refused model leaves every serving book while its peer remains');
  const during = await chat(false);
  assert.equal(during.status, 200);
  assert.equal(JSON.parse(await during.text()).choices[0].message.content, 'loopback-ok');
  assert.deepEqual(calls.slice(4), [peer], 'the refused model was not attempted');
  refused = false;
  await bench();
  await until(() => measured(model, 'ok'), 'recovered model has a new successful probe in every book');
  assert.equal(probes, 3 * probesPerBeat, 'refused models remained in all three probe rotations');
  console.log(`PASS workerd + isolated D1: live 200 / ready 503 cold → ready 200; qualified lead JSON/SSE 200 and 503 → Luna 200; refusal skipped → re-probed and restored; ${probes} loopback probes across all three bid caps`);
} catch (error) {
  console.error(error);
  try { console.error((await readFile(logPath,'utf8')).slice(-4000)); } catch {}
  process.exitCode=1;
} finally {
  if (dev?.pid) { try { process.kill(-dev.pid,'SIGTERM'); } catch {} }
  await out?.close();
  stub.closeAllConnections(); stub.close();
  await sleep(150);
  await rm(area,{recursive:true,force:true,maxRetries:2});
}
