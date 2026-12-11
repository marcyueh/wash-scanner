import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, basename } from 'node:path';
import { aborted } from 'node:util';
import { TradeStation } from './provider.mjs';
import { readQuote } from './market.mjs';
import { workspaceKeys, saveKeys, forgetKeys } from './credential-store.mjs';
import { saveJson } from './storage.mjs';
import { canonical, emptyHistory, mergeStatement, parseStatement, shiftDate, tradeDate } from './statement.mjs';
import { accountLabel, analysis, parseReport, tradePage } from './reporting.mjs';
import { buildLedger, calendarRiskChanges, criteria, defaults, washWindow, watchlist, withinQuoteRanges } from './wash.mjs';
import { sampleHistory, sampleQuotes } from './sample.mjs';
import { brokerAccounts, orderUpdates, mergeOrders } from './brokerage.mjs';

const root = fileURLToPath(new URL('.',import.meta.url));
try { process.loadEnvFile(join(root,'.env')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
const port = Number(process.env.WASH_PORT || 8726);
const dataDir = process.env.WASH_DATA_DIR || join(root,'.local');
const address = 'http://127.0.0.1:'+port;
const sampleTime = Date.now();
const sample = sampleHistory(sampleTime);
const sampleMarket = sampleQuotes(sampleTime);
const assets = new Map([['/',['index.html','text/html']],['/app.js',['app.js','text/javascript']],['/style.css',['style.css','text/css']]]);
for (const file of ['ui.js','records.js','calendar.js','scan-ranges.js','import-preview.js']) assets.set('/'+file,[file,'text/javascript']);
const ledgerCache=new WeakMap();
const calendarCache=new WeakMap();
function ledgerFor(h) {
  const cached=ledgerCache.get(h), now=Date.now();
  if (cached && tradeDate(cached.asOf)===tradeDate(now) && !cached.fills.some(f=>f.time>cached.asOf && f.time<=now)) return cached;
  const ledger=buildLedger(h,now);
  ledgerCache.set(h,ledger);
  return ledger;
}
function json(res,status,obj) {
  res.writeHead(status,{'Content-Type':'application/json'}); res.end(JSON.stringify(obj));
}
async function body(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw Error('Expected JSON input.');
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 28e6) throw Error('Choose a smaller date range. Maximum upload is 25 MB.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || '{}');
}

function createWorkspace(profile,dataDir) {
  function stored(name,fallback) {
    try { return JSON.parse(readFileSync(join(dataDir,name),'utf8')); }
    catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
  }
  let history = stored('history.json',emptyHistory());
  const recordVersions=new WeakMap();
  let stagedImport;
  function versionOf(record){
    if(!record)return '';
    if(!recordVersions.has(record))recordVersions.set(record,randomUUID());
    return recordVersions.get(record);
  }
  let clearGeneration=0;
  const settings = {live:criteria(stored('settings.json',defaults)),sample:criteria(stored('sample-settings.json',defaults))};
  const keyStore = workspaceKeys(dataDir);
  const keysFile = keyStore.file;
  let saved = keyStore.keys;
  const envId = profile === 'marc' ? process.env.TS_CLIENT_ID : '';
  const envSecret = profile === 'marc' ? process.env.TS_CLIENT_SECRET : '';
  const provider = new TradeStation(saved?.id || envId,saved?.secret || envSecret);
  function credentialStatus(){
    return {hasKeys:!!(saved || (provider.clientId && provider.secret)),remembered:!!saved,
      ...(!saved && keyStore.locked ? {savedKeyLocked:true} : {})};
  }
  function credentials(data){
    if([data.id,data.secret].some(v=>v!=null && typeof v!=='string'))throw Error('Enter a client ID and secret.');
    let id=data.id?.trim(),secret=data.secret?.trim();
    if(!id && !secret){
      id=saved?.id ?? provider.clientId;
      secret=saved?.secret ?? provider.secret;
    }
    if(!id || !secret)throw Error('Enter both the TradeStation client ID and client secret.');
    return {id,secret};
  }
  function rememberCredentials(pair){
    saveKeys(keysFile,pair.id,pair.secret);
    saved=pair;
  }
  let demoTape = {received:sampleTime,checked:sampleMarket.length,quotes:sampleMarket};
  let liveTape = null, liveJob = null, callback = null;
  let syncJob=null,syncError='',checkedAt=0;
  function syncStatus(){
    const link=history.tradestation;
    return {revision:[history,settings.live,liveTape].map(versionOf).join('/'),
      linked:!!link,connected:!!provider.auth,accountKey:link?.account,access:!!provider.auth && provider.accountAccess,syncedAt:link?.syncedAt,checkedAt:checkedAt || link?.syncedAt,since:link?.since,registration:history.registrations?.[link?.account],
      review:link?.review,unsupported:link?.unsupported,needsFeeBackfill:!!link && !link.routingFeesBackfilled,busy:!!syncJob,error:syncError};
  }
  async function syncBroker(account=history.tradestation?.account,registration=history.registrations?.[account],full=false){
    if(!provider.auth)throw Error('Connect TradeStation to sync brokerage records.');
    if(!provider.accountAccess)throw Error('Reconnect TradeStation with brokerage records enabled.');
    if(!account || !['Taxable','Roth IRA','IRA'].includes(registration))throw Error('Choose your brokerage account and its tax registration.');
    if(history.tradestation && history.tradestation.account!==account)
      throw Error('A different TradeStation account is already linked to this profile.');
    // Refresh older normalized orders once to recover executed partials and routing fees.
    full ||= !history.tradestation?.routingFeesBackfilled;
    if(syncJob){
      if(syncJob.account!==account || syncJob.registration!==registration)throw Error('Another account sync is in progress.');
      if(full && !syncJob.full){
        await syncJob.promise;
        return syncBroker(account,registration,true);
      }
      return syncJob.promise;
    }
    const controller=new AbortController(),signal=AbortSignal.any([controller.signal,AbortSignal.timeout(600000)]);
    const job={account,registration,controller,full};syncJob=job;syncError='';
    job.promise=(async()=>{
      const accounts=await brokerAccounts(provider,signal);
      const selected=accounts.find(a=>a.key===account);
      if(!selected)throw Error('The linked equity account is unavailable under this TradeStation login.');
      const changes=await orderUpdates(provider,selected.id,full?null:history.tradestation?.syncedAt,signal);
      signal.throwIfAborted();
      const next=mergeOrders(history,account,registration,changes);
      if(full && !next.tradestation.routingFeesBackfilled){
        const updated={...next,tradestation:{...next.tradestation,partialFillBackfill:true,routingFeesBackfilled:true}};
        saveJson(join(dataDir,'history.json'),updated);history=updated;
      }else if(next!==history){saveJson(join(dataDir,'history.json'),next);history=next;}
      checkedAt=Date.now();
    })().catch(e=>{syncError=e.message;throw e;}).finally(()=>{syncJob=null;});
    return job.promise;
  }
  function autoSync(){
    if(provider.auth && provider.accountAccess && history.tradestation && !syncJob)void syncBroker().catch(()=>{});
  }
  setInterval(autoSync,300000).unref();
  function scanResult(mode,h,ledger){
    const tape = mode === 'live' ? liveTape : demoTape;
    if(!tape || (mode==='live' && !h.imports.length))return null;
    const filters=settings[mode];
    let missingAvgVolume=0;
    if(filters.avgVolumeEnabled){
      const stale=mode==='live' && tape.volumeDay!==tradeDate(Date.now());
      for(const quote of tape.quotes){
        if(!withinQuoteRanges(quote,filters))continue;
        if(stale || quote.avgVolume===undefined)return null; // Wider criteria or a new date need another lookup.
        if(quote.avgVolume===null)missingAvgVolume++;
      }
    }
    return {...watchlist(tape.quotes,ledger,filters),received:tape.received,checked:tape.checked,available:tape.quotes.length,missingQuotes:tape.missingQuotes??0,missingAvgVolume};
  }
  function scanProgress(){
    if(!liveJob)return '';
    const seconds=Math.ceil((liveJob.retryAt-Date.now())/1000);
    return liveJob.progress+(seconds>0?' · TradeStation retry in '+seconds+'s':'');
  }
  function view(mode) {
    const filters = settings[mode];
    const h = mode === 'live' ? history : sample;
    const ledger = ledgerFor(h);
    return {profile,mode,filters,broker:syncStatus(),connected:!!provider.auth,...credentialStatus(),
      history:{version:versionOf(h),first:ledger.first,last:ledger.last,count:ledger.count,accounts:ledger.accounts,hasTaxableFills:ledger.hasTaxableFills,
        assumptions:ledger.assumptions.map(note=>({...note,entries:note.entries.map(f=>({
          time:f.time,brokerOpened:f.brokerOpened,qty:f.qty,price:f.price,opening:f.opening,account:accountLabel(h,f.account)
        }))})),
        imports:h.imports.map(i=>({...i,accountLabel:accountLabel(h,i.account)})),
        hasIra:Object.values(h.accounts).includes('retirement'),
        ...analysis(ledger,100,h,'all',mode==='live'?syncStatus().checkedAt:undefined)},result:scanResult(mode,h,ledger),
      progress:mode === 'live' && liveJob ? scanProgress() : null};
  }
  async function checkSymbol(mode,data,res){
    const symbol=typeof data.symbol==='string'?canonical(data.symbol):'';
    if(!/^[A-Z]{1,6}(?:\.[A-Z])?$/.test(symbol))throw Error('Enter one stock symbol, such as UAL or BRK.B.');
    let refreshed=false;
    if(mode==='live' && history.tradestation && provider.auth && provider.accountAccess){
      const controller=new AbortController();
      res.on('close',()=>{if(!res.writableEnded)controller.abort();});
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]);
      try{
        await Promise.race([syncBroker(),aborted(signal,res)]);
        refreshed=!signal.aborted;
      }catch{ /* Keep the saved window visible with a sync warning below. */ }
    }
    const h=mode==='live'?history:sample,ledger=ledgerFor(h);
    const warning=mode==='live' && h.tradestation && !refreshed?
      'TradeStation orders were not refreshed. Using saved records only.':'';
    return {...washWindow(ledger,symbol),warning,version:versionOf(h),day:tradeDate(ledger.asOf)};
  }
  async function sweep(job,filters) {
    const signal = job.controller.signal;
    const stocks = await provider.stocks(signal);
    const quotes = [];
    let missingQuotes=0;
    const setRetry=until=>{job.retryAt=until;};
    for (let i=0; i<stocks.length; i+=100) {
      const batch = stocks.slice(i,i+100);
      const progress = 'Reading quotes · '+i.toLocaleString()+' / '+stocks.length.toLocaleString();
      job.progress = progress;
      const raw = await provider.quotes(batch.map(s => s.symbol),signal,setRetry);
      const bySymbol = new Map(raw.map(q => [q.Symbol,q]));
      for (const stock of batch) {
        const quote = bySymbol.get(stock.symbol);
        if(!quote || quote.Error){missingQuotes++;continue;}
        const parsed = quote && readQuote(quote,stock);
        if (parsed) quotes.push(parsed);
      }
    }
    if(missingQuotes===stocks.length)throw Error('TradeStation returned no quotes for the requested symbols. Check market data access and retry.');
    const received=Date.now(),volumeDay=tradeDate(received);
    if(filters.avgVolumeEnabled){
      const candidates=quotes.filter(q=>withinQuoteRanges(q,filters));
      const through=shiftDate(volumeDay,-1);
      for(const [i,quote] of candidates.entries()){
        signal.throwIfAborted();
        const progress='Reading daily volume · '+i.toLocaleString()+' / '+candidates.length.toLocaleString();
        job.progress=progress;
        quote.avgVolume=await provider.dailyVolume(quote.symbol,through,signal,setRetry);
      }
    }
    signal.throwIfAborted();
    return {received,checked:stocks.length,quotes,missingQuotes,volumeDay:filters.avgVolumeEnabled?volumeDay:null};
  }
  function endCallback() {
    if (!callback) return;
    clearTimeout(callback.timer);
    callback.listener?.close();
    callback = null;
  }
  async function finishSignIn(req,res) {
      const u = new URL(req.url,'http://localhost');
      const attempt=callback;
      if (req.method !== 'GET' || u.pathname !== '/' || !attempt || !provider.pending || provider.pending.exchanging || u.searchParams.get('state') !== provider.pending.state) {
        res.writeHead(400); res.end('Invalid sign-in callback.'); return;
      }
      try {
        await provider.finish(u.searchParams.get('code'),u.searchParams.get('state'));
        autoSync();
        res.writeHead(303,{Location:attempt.origin+'/?mode=live&profile='+profile,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}); res.end();
      } catch (e) { res.writeHead(400,{'Content-Type':'text/plain'}); res.end(e.message); }
      finally { if(callback===attempt)endCallback(); }
  }
  async function connect(data,origin) {
    if (callback) throw Error('Sign-in is already open. Complete it or cancel the connection.');
    const pair=credentials(data);
    if(data.remember)rememberCredentials(pair);
    const standard=[3001,3000,31022,8080,80];
    const selected=data.callbackPort ?? (data.dedicated?'app':data.dedicated===false?'auto':'3001');
    if(!['app','auto',...standard.map(String)].includes(selected))throw Error('Choose a listed callback URL.');
    const attempt = {listener:null,timer:null,origin};
    callback=attempt;
    try {
      let redirect;
      const ports=selected==='app'?[port]:selected==='auto'?standard:[Number(selected)];
      for (const p of ports) {
        if(p===port){redirect='http://localhost:'+p;break;}
        const listener = http.createServer(finishSignIn);
        try {
          await new Promise((resolve,reject) => {
            listener.once('error',reject);
            listener.listen(p,'127.0.0.1',() => { listener.off('error',reject); resolve(); });
          });
          if(callback!==attempt){listener.close();throw Error('Sign-in was cancelled.');}
          redirect = new URL('http://localhost:'+p).origin;
          callback.listener = listener;
          break;
        } catch (e) { if (!['EACCES','EADDRINUSE'].includes(e.code)) throw e; }
      }
      if(!redirect)throw Error(selected==='auto'?'All standard callback ports are unavailable. Free a registered port and retry.':
        'Callback port '+selected+' is unavailable. Close the app using that port, or select another callback registered with this TradeStation key.');
      const url = provider.begin(pair.id,pair.secret,redirect,data.readAccount!==false);
      callback.timer = setTimeout(() => { endCallback(); provider.pending = null; },600000).unref();
      return url;
    } catch (e) { if(callback===attempt)endCallback(); throw e; }
  }
  async function handle(req,res,url) {
    const mode = url.searchParams.get('mode') === 'live' ? 'live' : 'sample';
    if (req.method === 'GET') {
      if(url.pathname==='/api/recordsummary'){
        return json(res,200,{profile,version:versionOf(history),fills:ledgerFor(history).count,
          accounts:Object.keys(history.accounts).map(a=>accountLabel(history,a)),imports:history.imports.length});
      }
      if (url.pathname === '/api/state') return json(res,200,view(mode));
      if (url.pathname === '/api/calendar') {
        const h=mode==='live'?history:sample, scope=url.searchParams.get('account') || 'all';
        const date=url.searchParams.get('date') || '';
        if(!/^\d{4}-\d{2}-\d{2}$/.test(date))throw Error('Choose a clearance date.');
        const ledger=ledgerFor(h), key=scope+'|'+date;
        if(!calendarCache.has(ledger))calendarCache.set(ledger,new Map());
        const cache=calendarCache.get(ledger);
        if(cache.has(key))return json(res,200,cache.get(key));
        const report=analysis(ledger,100,h,scope);
        const latest=new Map();
        for(const w of [...report.open,...report.modeledWindows]){
          if(!latest.has(w.symbol) || latest.get(w.symbol)<w.clearDate)latest.set(w.symbol,w.clearDate);
        }
        const symbols=[...latest.keys()].filter(symbol=>latest.get(symbol)===date);
        if(!symbols.length)return json(res,200,{rows:[]});
        const anchor=shiftDate(date,-31),today=tradeDate(ledger.asOf);
        const day=anchor>today?today:anchor;
        const result={day,rows:calendarRiskChanges(h,ledger,scope,symbols,day)};
        cache.set(key,result);
        return json(res,200,result);
      }
      if (url.pathname === '/api/analysis') {
        const h=mode==='live'?history:sample,scope=url.searchParams.get('account') || 'all';
        return json(res,200,analysis(ledgerFor(h),100,h,scope,mode==='live'?syncStatus().checkedAt:undefined,url.searchParams.get('year')));
      }
      if (url.pathname === '/api/syncstatus')return json(res,200,syncStatus());
      if (url.pathname === '/api/brokeraccounts') {
        const accounts=await brokerAccounts(provider,AbortSignal.timeout(30000));
        return json(res,200,accounts.filter(a=>!history.tradestation || a.key===history.tradestation.account).map(({key,label})=>({key,label})));
      }
      if (url.pathname === '/api/trades') {
        const h=mode==='live' ? history : sample;
        return json(res,200,tradePage(h,ledgerFor(h),url.searchParams));
      }
      if (url.pathname === '/api/progress') return json(res,200,{message:scanProgress()});
      return json(res,404,{error:'Unknown route.'});
    }
    if (req.method !== 'POST' || req.headers.origin !== 'http://'+req.headers.host) return json(res,403,{error:'Open the scanner locally to make changes.'});
    const generation=clearGeneration;
    const data = await body(req);
    if(generation!==clearGeneration){
      if(url.pathname==='/api/import')return json(res,409,{code:'preview_changed',error:'Records were cleared. Review the updated preview before saving.'});
      throw Error('Records were cleared. Retry with the current ledger.');
    }
    if(url.pathname==='/api/clearrecords'){
      if(mode!=='live' || data.confirmProfile!==profile || !data.version || data.version!==recordVersions.get(history))
        throw Error('Reopen the confirmation to review the current profile and records.');
      if(syncJob || liveJob)throw Error('Wait for the current sync or scan to finish, then try again.');
      const cleared=emptyHistory();
      saveJson(join(dataDir,'history.json'),cleared);
      history=cleared;clearGeneration++;liveTape=null;stagedImport=null;syncError='';checkedAt=0;
      return json(res,200,{profile,cleared:true});
    }
    if(url.pathname==='/api/refresh'){
      ledgerCache.delete(mode==='live'?history:sample);
      return json(res,200,view(mode));
    }
    if(url.pathname==='/api/savecredentials'){
      rememberCredentials(credentials(data));
      return json(res,200,credentialStatus());
    }
    if(url.pathname==='/api/brokersync'){
      if(mode!=='live')throw Error('Switch to Live market to sync real brokerage records.');
      await syncBroker(data.account,data.registration,true);return json(res,200,view('live'));
    }
    if (['/api/import','/api/preview'].includes(url.pathname)) {
      const name=basename(data.name || 'Statement.csv');
      const token=createHash('sha256').update(JSON.stringify([versionOf(history),name,data.zone,data.accountType])).update(data.csv).digest('hex');
      const saving=url.pathname==='/api/import';
      if(saving && data.previewToken!==token)
        return json(res,409,{code:'preview_changed',error:'Records or import settings changed. Review the updated preview before saving.'});
      let next=saving && stagedImport?.token===token?stagedImport.next:null;
      if(!next){
        const parsed=parseStatement(data.csv,data.zone,data.accountType),conflicts=[];
        next=mergeStatement(history,parsed,name,conflicts);
        if(conflicts.length){
          if(saving)throw Error('Resolve overlapping record conflicts before saving.');
          return json(res,200,{account:accountLabel({...history,accounts:{...history.accounts,[parsed.account]:parsed.accountType}},parsed.account),
            conflicts,executionRows:parsed.executionRows});
        }
        const ledger=ledgerFor(next);
        if(!saving){
          const report=parseReport(history,next,parsed,ledger);
          stagedImport={token,next};
          return json(res,200,{...report,previewToken:token});
        }
      }
      saveJson(join(dataDir,'history.json'),next); history = next;stagedImport=null;
      return json(res,200,view('live'));
    }
    if (url.pathname === '/api/connect') return json(res,200,{url:await connect(data,req.headers.origin)});
    if (url.pathname === '/api/disconnect') {
      syncJob?.controller.abort();
      liveJob?.controller.abort(); liveTape = null; endCallback(); provider.pending = null; provider.auth = null;
      if (data.forget) {
        forgetKeys(keysFile); saved = null;
        provider.clientId = envId || ''; provider.secret = envSecret || '';
      }
      return json(res,200,view(mode));
    }
    if (url.pathname === '/api/stop') { if(mode==='live')liveJob?.controller.abort(); return json(res,200,{}); }
    if (url.pathname === '/api/checksymbol') return json(res,200,await checkSymbol(mode,data,res));
    if (url.pathname === '/api/skip') {
      const symbol=canonical(String(data.symbol || ''));
      if (!/^[A-Z0-9][A-Z0-9.]{0,23}$/.test(symbol) || typeof data.skip!=='boolean') throw Error('Choose a valid ticker.');
      const skipped=new Set(settings[mode].exclude.split(', ').filter(Boolean));
      if (data.skip) skipped.add(symbol); else skipped.delete(symbol);
      const next={...settings[mode],exclude:[...skipped].join(', ')};
      saveJson(join(dataDir,mode === 'live' ? 'settings.json' : 'sample-settings.json'),next);
      settings[mode]=next;
      return json(res,200,view(mode));
    }
    if (url.pathname === '/api/criteria' || url.pathname === '/api/scan') {
      const previousRevision=syncStatus().revision;
      const next = criteria({...settings[mode],...data,exclude:settings[mode].exclude});
      if(url.pathname==='/api/scan' && mode==='live'){
        if(liveJob)throw Error('A scan is already running.');
        if(!history.imports.length)throw Error('Import brokerage records before scanning live.');
        if(!provider.auth)throw Error('Connect TradeStation for live quotes.');
      }
      saveJson(join(dataDir,mode === 'live' ? 'settings.json' : 'sample-settings.json'),next);
      settings[mode] = next;
      if(url.pathname==='/api/criteria'){
        const h=mode==='live'?history:sample;
        return json(res,200,{filters:next,result:scanResult(mode,h,ledgerFor(h)),previousRevision,revision:syncStatus().revision});
      }
      if (mode === 'sample') {
        const received = Date.now(), quotes = sampleQuotes(received);
        demoTape = {received,checked:quotes.length,quotes};
      } else {
        const job = {controller:new AbortController(),progress:'Loading stock universe…'};
        liveJob = job;
        res.on('close',() => { if (!res.writableEnded) job.controller.abort(); });
        try {
          if(history.tradestation){
            job.progress='Checking latest brokerage orders…';
            const signal=job.controller.signal;
            await Promise.race([syncBroker(),aborted(signal,job)]);
            signal.throwIfAborted();
          }
          liveTape = await sweep(job,next);
        }
        catch (e) { if (job.controller.signal.aborted) throw Error('Scan stopped.'); liveTape=null;throw e; }
        finally { liveJob = null; }
      }
      return json(res,200,view(mode));
    }
    json(res,404,{error:'Unknown route.'});
  }
  return {handle,finishSignIn,awaiting:state => !!state && provider.pending?.state === state};
}

const directories = new Map([['marc',dataDir],['joe',join(dataDir,'joe')]]);
const workspaces = new Map();
const server = http.createServer(async (req,res) => {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  try {
    const host = req.headers.host;
    if (![new URL(address).host,'localhost:'+port].includes(host)) return json(res,403,{error:'Local requests only.'});
    const url = new URL(req.url,address);
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('state')) {
      const state = url.searchParams.get('state');
      const owner = [...workspaces.values()].find(workspace => workspace.awaiting(state));
      if (!owner) return json(res,400,{error:'Invalid sign-in callback.'});
      return await owner.finishSignIn(req,res);
    }
    const scoped = /^\/api\/profiles\/([^/]+)\/([a-z]+)$/.exec(url.pathname);
    const queryProfile = url.searchParams.get('profile');
    if (scoped && queryProfile !== null && queryProfile !== scoped[1]) return json(res,400,{error:'Conflicting profile selection.'});
    const profile = scoped?.[1] ?? queryProfile ?? 'marc';
    if (!directories.has(profile)) return json(res,400,{error:'Choose Marc or Joe.'});
    if (scoped) url.pathname = '/api/'+scoped[2];
    if (req.method === 'GET') {
      if (url.pathname === '/api/health') return json(res,200,{app:'wash-scanner',instance:process.env.WASH_INSTANCE});
      const asset = assets.get(url.pathname);
      if (asset) {
        const content = await readFile(join(root,'public',asset[0]));
        res.writeHead(200,{'Content-Type':asset[1]+'; charset=utf-8'});
        return res.end(content);
      }
    }
    let workspace = workspaces.get(profile);
    if (!workspace) {
      try { workspace = createWorkspace(profile,directories.get(profile)); }
      catch { return json(res,500,{error:'Could not load '+(profile==='joe'?'Joe':'Marc')+'’s saved workspace. Check the local data files and saved credentials.'}); }
      workspaces.set(profile,workspace);
    }
    await workspace.handle(req,res,url);
  } catch (e) { if (!res.destroyed && !res.headersSent) json(res,400,{error:e.message}); }
});
server.listen(port,'127.0.0.1',() => console.log('Wash Scanner is ready at '+address));
