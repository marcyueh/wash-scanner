import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { mkdtemp,rm,readFile,writeFile,readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

test('live workflow joins imported fills to quote batches, reimports and persists history',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'wash-scan-test-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  // Intercept only this child process's HTTP client. No broker login or market subscription is needed.
  const mock='data:text/javascript,'+encodeURIComponent(`
    import {existsSync} from 'node:fs';
    import {join} from 'node:path';
    import {equitySessionDates} from '${new URL('../settlement.mjs',import.meta.url).href}';
    globalThis.fetch = async (url,options) => {
      if(url.includes('oauth/token') && options.body.get('code')==='saved-key-check' &&
         (options.body.get('client_id')!=='saved-joe' || options.body.get('client_secret')!=='test-secret-for-joe'))
        return Response.json({error:'invalid_client'},{status:401});
      if (url.includes('oauth/token')) return Response.json({access_token:'testing',expires_in:1200});
      if(url.endsWith('/brokerage/accounts') && existsSync(join(process.env.WASH_DATA_DIR,'orders-failed')))return new Response('',{status:403});
      if(url.endsWith('/brokerage/accounts'))return Response.json({Accounts:[{AccountID:'fixture-1234',AccountType:'Margin',Currency:'USD'}]});
      if(url.includes('/brokerage/accounts/fixture-1234/')){
        const hold=join(process.env.WASH_DATA_DIR,'pause-orders');
        if(url.includes('historicalorders')){
          const deadline=Date.now()+8000;
          while(existsSync(hold) && Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,15));
        }
        const when=new Date(Date.now()-300000).toISOString();
        return Response.json({Orders:[{OrderID:'sample-order',AccountID:'fixture-1234',Status:'FLL',Currency:'USD',OpenedDateTime:when,ClosedDateTime:when,
          CommissionFee:'0.01',FilledPrice:'10.50',Legs:[{AssetType:'STOCK',Symbol:'TSFIX',BuyOrSell:'Buy',OpenOrClose:'Open',ExecQuantity:'3'}]}]});
      }
      if (url.includes('nasdaqtraded.txt')) return new Response('Symbol|Security Name|Test Issue|ETF|Listing Exchange\\nABC|Alpha Inc|N|N|Q\\nXYZ|Other Inc|N|N|Q');
      if (url.includes('/quotes/')){
        const failed=existsSync(join(process.env.WASH_DATA_DIR,'quotes-failed'))?['ABC','XYZ']:
          existsSync(join(process.env.WASH_DATA_DIR,'quotes-partial'))?['ABC']:[];
        return Response.json({Quotes:['ABC','XYZ'].filter(s=>!failed.includes(s)).map(Symbol=>({Symbol,Ask:'10.51',Bid:'10.01',Last:'10.2',Volume:'100',MarketFlags:{IsDelayed:false}})),
          Errors:failed.map(Symbol=>({Symbol,Error:'Unavailable'}))});
      }
      if (url.includes('/barcharts/')) {
        const through=new URL(url).searchParams.get('lastdate').slice(0,10);
        return Response.json({Bars:equitySessionDates(through,url.includes('/XYZ?')?20:3).map(d=>({
          TimeStamp:d+'T21:00:00Z',TotalVolume:'750000',BarStatus:'Closed'
        }))});
      }
      throw Error('Unexpected external request');
    };
  `);
  const probe=net.createServer(); probe.listen(0,'127.0.0.1'); await once(probe,'listening');
  const port=probe.address().port; await new Promise(resolve=>probe.close(resolve));
  const base='http://127.0.0.1:'+port;
  let child;
  async function start() {
    child=spawn(process.execPath,['--import',mock,'server.mjs'],{
      cwd:new URL('../',import.meta.url),env:{...process.env,TS_CLIENT_ID:'legacy-id',TS_CLIENT_SECRET:'legacy-secret',WASH_PORT:String(port),WASH_DATA_DIR:folder},stdio:['ignore','pipe','pipe'],windowsHide:true
    });
    let startupError='';
    child.stderr.on('data',chunk=>{startupError+=chunk;});
    await Promise.race([once(child.stdout,'data'),once(child,'exit').then(()=>{throw Error('Test server exited before startup. '+startupError);})]);
  }
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit=once(child,'exit'); child.kill(); await exit;
    }
  }
  await start(); t.after(stop);
  async function post(route,data,expected=200,profile='marc',origin=base) {
    if(route==='import' && expected===200 && !Object.hasOwn(data,'previewToken')){
      const preview=await post('preview',data,200,profile,origin);
      data={...data,previewToken:preview.previewToken};
    }
    const res=await fetch(origin+'/api/profiles/'+profile+'/'+route+'?mode=live',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(data)});
    const result=await res.json(); assert.equal(res.status,expected,JSON.stringify(result)); return result;
  }
  const day=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'2-digit',month:'2-digit',day:'2-digit'}).format(Date.now()-86400000);
  const csv=[
    'Account Statement for TEST (Individual)','','Cash Balance','DATE,TIME,TYPE,DESCRIPTION,AMOUNT,Misc Fees,Commissions & Fees',
    day+',09:40:00,TRD,BOT +40 ABC @10,-400,,',day+',09:40:20,TRD,SOLD -40 ABC @9.9,396,,',
    '','Account Trade History','Exec Time,Type,Symbol,Side,Qty,Price,Pos Effect',
    day+' 09:40:20,STOCK,ABC,SELL,-40,9.9,TO CLOSE',day+' 09:40:00,STOCK,ABC,BUY,+40,10,TO OPEN'
  ].join('\n');
  const settings={min:.50,max:.50};
  const state=async profile=>(await fetch(base+'/api/profiles/'+profile+'/state?mode=live')).json();
  const status=async()=>(await fetch(base+'/api/profiles/marc/syncstatus')).json();
  assert.equal((await state('marc')).hasKeys,true);
  const beforeRefresh=await state('marc');
  const refreshed=await post('refresh',{});
  assert.ok(refreshed.history.asOf>beforeRefresh.history.asOf);
  assert.deepEqual(refreshed.filters,beforeRefresh.filters);
  assert.equal(refreshed.history.count,beforeRefresh.history.count);
  assert.equal((await state('joe')).hasKeys,false);
  const noHistory=await post('checksymbol',{symbol:'XYZ'},200,'joe');
  assert.equal(noHistory.status,'review');
  assert.match(noHistory.reason,/Import taxable/);
  for(const symbol of ['','ABC,XYZ','ABC XYZ','../ABC','123',null])await post('checksymbol',{symbol},400);
  assert.equal((await fetch(base+'/api/state?mode=live&profile=jo')).status,400);
  assert.equal((await fetch(base+'/api/profiles/jo/state?mode=live')).status,400);
  assert.equal((await fetch(base+'/api/profiles/joe/state?profile=marc')).status,400);
  await post('scan',settings,400);
  assert.notEqual((await state('marc')).filters.min,settings.min);
  const preview=await post('preview',{csv,name:'session.csv'});
  assert.equal(preview.added,2); assert.equal(preview.reconciled,2);
  assert.equal((await (await fetch(base+'/api/trades?mode=live')).json()).count,0);
  await post('import',{csv,name:'session.csv'},409);
  await post('import',{csv,name:'session.csv',zone:'America/Chicago',previewToken:preview.previewToken},409);
  await post('import',{csv,name:'session.csv',previewToken:preview.previewToken});
  const stale=await post('import',{csv,name:'session.csv',previewToken:preview.previewToken},409);
  assert.equal(stale.code,'preview_changed');
  assert.equal((await state('marc')).history.imports.length,1);
  const offline=await post('checksymbol',{symbol:' abc ',filters:{universe:'risk'}});
  assert.equal(offline.symbol,'ABC');
  assert.equal(offline.status,'active');
  assert.equal(Math.round(offline.riskCents),400);
  assert.equal(offline.buyClearDate,offline.clearDate);
  assert.equal(offline.sellClearDate,null);
  assert.match(offline.clearDate,/^\d{4}-\d{2}-\d{2}$/);
  const sample=await (await fetch(base+'/api/profiles/marc/checksymbol?mode=sample',{method:'POST',
    headers:{origin:base,'content-type':'application/json'},body:JSON.stringify({symbol:'DALT'})})).json();
  assert.equal(sample.status,'clear');
  assert.equal(sample.symbol,'DALT');
  assert.notEqual((await status()).revision,beforeRefresh.broker.revision);
  const repeated=await post('preview',{csv,name:'session.csv'});
  assert.equal(repeated.added,0);assert.equal(repeated.existing,2);
  const conflict=await post('preview',{csv:csv.replace('ABC,SELL,-40','ABC,SELL,-39'),name:'overlap.csv'});
  assert.equal(conflict.conflicts[0].symbol,'ABC');
  assert.equal(conflict.conflicts[0].saved[0].qty,-40);
  assert.equal(conflict.conflicts[0].uploaded[0].qty,-39);
  assert.equal(conflict.previewToken,undefined);
  const sell=await (await fetch(base+'/api/trades?mode=live&symbol=abc&side=sell')).json();
  assert.equal(sell.count,1);assert.equal(Math.round(sell.rows[0].pnl),-400);
  assert.equal(sell.rows[0].price,9.9);
  const rounds=await (await fetch(base+'/api/trades?mode=live&view=rounds&outcome=loss')).json();
  assert.equal(rounds.count,1);assert.equal(rounds.rows[0].exit-rounds.rows[0].entry,20000);
  assert.equal(rounds.rows[0].shares,40);assert.equal(rounds.rows[0].pnl,-400);
  // Occupy the requested port if another local application hasn't already reserved it.
  const occupied=net.createServer();
  try {
    occupied.listen(3001,'127.0.0.1');await once(occupied,'listening');
  } catch(e) {if(!['EADDRINUSE','EACCES'].includes(e.code))throw e;}
  try {
    const busy=await post('connect',{id:'test',secret:'test',callbackPort:'3001'},400);
    assert.match(busy.error,/port 3001 is unavailable/);
  } finally {if(occupied.listening)await new Promise(resolve=>occupied.close(resolve));}
  await post('connect',{id:'test',secret:'test',callbackPort:'40000'},400);
  const auth=await post('connect',{id:'test',secret:'test',callbackPort:'app'});
  const joeOrigin='http://localhost:'+port;
  const joeAuth=await post('connect',{id:'joe-test',secret:'joe-secret',dedicated:true},200,'joe',joeOrigin);
  const params=new URL(auth.url).searchParams;
  assert.equal(params.get('redirect_uri'),'http://localhost:'+port);
  assert.ok(params.get('scope').split(' ').includes('ReadAccount'));
  assert.ok(!params.get('scope').split(' ').includes('Trade'));
  assert.equal(params.get('prompt'),'login');
  assert.equal(new URL(joeAuth.url).searchParams.get('prompt'),'login');
  const callback=new URL(params.get('redirect_uri'));
  callback.hostname='127.0.0.1';callback.search=new URLSearchParams({code:'fixture',state:params.get('state')});
  const signedIn=await fetch(callback,{redirect:'manual'});
  assert.equal(signedIn.status,303);
  assert.equal(new URL(signedIn.headers.get('location')).searchParams.get('profile'),'marc');
  assert.equal((await state('joe')).connected,false);
  callback.searchParams.set('state',new URL(joeAuth.url).searchParams.get('state'));
  const joeSignIn=await fetch(callback,{redirect:'manual'});
  assert.equal(joeSignIn.status,303);
  assert.equal(new URL(joeSignIn.headers.get('location')).origin,joeOrigin);
  assert.equal(new URL(joeSignIn.headers.get('location')).searchParams.get('profile'),'joe');
  await writeFile(join(folder,'quotes-failed'),'1');
  const failedQuote=await post('checksymbol',{symbol:'XYZ'});
  assert.equal(failedQuote.status,'clear');
  assert.equal(failedQuote.quote,undefined);
  assert.match((await post('scan',settings,400)).error,/returned no quotes/);
  assert.equal((await state('marc')).result,null);
  await rm(join(folder,'quotes-failed'));
  await writeFile(join(folder,'quotes-partial'),'1');
  assert.equal((await post('scan',settings)).result.missingQuotes,1);
  await rm(join(folder,'quotes-partial'));
  const clear=await post('scan',settings);
  assert.deepEqual(clear.result.rows.map(q=>q.symbol),['XYZ']);
  assert.equal(clear.result.withheld[0].reason,'Previously traded');
  const match=await post('checksymbol',{symbol:'xyz'});
  assert.equal(match.status,'clear');
  assert.equal(match.riskCents,0);
  assert.equal(match.fills,0);
  const under=await post('checksymbol',{symbol:'XYZ',filters:{min:10,max:0,volumeMax:0,avgVolumeEnabled:true}});
  assert.deepEqual(under,match);
  const rothCheck=await post('checksymbol',{symbol:'ABC',filters:{universe:'roth'}});
  assert.equal(rothCheck.status,'active');
  assert.equal(rothCheck.clearDate,offline.clearDate);
  const within=await post('checksymbol',{symbol:'ABC',filters:{universe:'risk',riskLimit:4}});
  assert.deepEqual(within,rothCheck);
  assert.equal((await state('marc')).broker.revision,clear.broker.revision);
  assert.equal((await state('joe')).history.count,0);
  const avg={avgVolumeEnabled:true,avgVolumeMin:750000,avgVolumeMax:750000};
  const incomplete=await post('checksymbol',{symbol:'ABC',filters:{...avg,universe:'risk',riskLimit:4}});
  assert.deepEqual(incomplete,rothCheck);
  assert.equal((await post('criteria',avg)).result,null);
  const checked=await post('scan',avg);
  assert.deepEqual(checked.result.rows.map(q=>[q.symbol,q.avgVolume]),[['XYZ',750000]]);
  assert.equal(checked.result.missingAvgVolume,1);
  assert.equal((await post('criteria',{avgVolumeMin:0,avgVolumeMax:700000})).result.rows.length,0);
  await post('criteria',{avgVolumeEnabled:false});
  const skipped=await post('skip',{symbol:'xyz',skip:true});
  const manual=await post('checksymbol',{symbol:'XYZ',filters:{exclude:''}});
  assert.deepEqual(manual,match);
  assert.equal((await status()).revision,skipped.broker.revision);
  assert.notEqual(skipped.broker.revision,checked.broker.revision);
  assert.equal(skipped.result.rows.length,0);
  const repeat=await post('scan',{...settings,scope:'traded',qty:20,cap:2,exclude:''});
  assert.equal(repeat.result.rows.length,0);
  const restored=await post('skip',{symbol:'XYZ',skip:false});
  assert.deepEqual(restored.result.rows.map(q=>q.symbol),['XYZ']);
  const iraCsv=[
    'Account Statement for TEST-IRA (Roth IRA)','','Cash Balance','DATE,TIME,TYPE,DESCRIPTION,AMOUNT,Misc Fees,Commissions & Fees',
    day+',09:40:25,TRD,BOT +35 ABC @10,-350,,',day+',09:41:10,TRD,BOT +1 XYZ @10,-10,,',
    '','Account Trade History','Exec Time,Type,Symbol,Side,Qty,Price,Pos Effect',
    day+' 09:41:10,STOCK,XYZ,BUY,+1,10,TO OPEN',day+' 09:40:25,STOCK,ABC,BUY,+35,10,TO OPEN'
  ].join('\n');
  const roth={csv:iraCsv,name:'roth.csv',accountType:'retirement'};
  const emptyJoe=await state('joe');
  assert.equal(emptyJoe.history.count,0);
  assert.equal(emptyJoe.history.imports.length,0);
  assert.equal(emptyJoe.result,null);
  assert.equal((await post('preview',roth,200,'joe')).added,2);
  const joeImport=await post('import',roth,200,'joe');
  assert.equal(joeImport.history.permanentCents,0);
  assert.equal(joeImport.history.matchCount,0);
  assert.equal((await state('marc')).history.matchCount,0);
  assert.equal((await post('preview',roth)).added,2);
  await post('skip',{symbol:'JOE',skip:true},200,'joe');
  await post('disconnect',{forget:true},200,'joe');
  assert.equal((await state('joe')).hasKeys,false);
  assert.equal((await state('marc')).connected,true);
  assert.deepEqual((await post('preview',roth)).issues,[]);
  const partial=await post('import',roth);
  const scoped=async account=>(await fetch(base+'/api/profiles/marc/analysis?mode=live&account='+account)).json();
  const rr=await scoped('roth');
  assert.equal(rr.open.length,0); assert.equal(rr.matchCount,1); assert.equal(rr.permanentCents,350);
  assert.match(rr.matches[0].saleAccount,/Taxable/);assert.match(rr.matches[0].replacementAccount,/Roth IRA/);
  assert.equal((await scoped('regular')).open[0].shares,5);
  assert.equal((await scoped('tradestation')).matchCount,0);
  assert.equal(partial.history.open[0].shares,5);assert.equal(partial.history.permanentCents,350);
  const reduced=await post('checksymbol',{symbol:'ABC'});
  assert.equal(reduced.status,'active');assert.equal(Math.round(reduced.riskCents),50);
  assert.equal(partial.result.rows.length,0);assert.equal(partial.history.open[0].entryCents,50);
  assert.equal((await post('import',roth)).history.matchCount,1);
  const newCsv=csv.replace(day+',09:40:00,TRD',day+',09:41:00,TRD,BOT +40 ABC @10,-400,,\n'+day+',09:40:00,TRD')
    .replace(day+' 09:40:20,STOCK',day+' 09:41:00,STOCK,ABC,BUY,+40,10,TO OPEN\n'+day+' 09:40:20,STOCK');
  const imported=await post('import',{csv:newCsv,name:'updated.csv'});
  assert.equal(imported.history.count,5); assert.equal(imported.history.matchCount,2);
  assert.equal(imported.history.open.length,0);assert.equal(Math.round(imported.history.carried),50);
  assert.equal(imported.result.rows.length,0);
  assert.equal((await post('checksymbol',{symbol:'ABC'})).status,'clear');
  await post('skip',{symbol:'FRESH',skip:true});
  const [broker]=await (await fetch(base+'/api/profiles/marc/brokeraccounts')).json();
  assert.ok(broker.key.startsWith('ts:'));assert.ok(!JSON.stringify(broker).includes('fixture-'));
  const beforeSync=await post('preview',{csv,name:'session.csv'});
  const synced=await post('brokersync',{account:broker.key,registration:'Taxable'});
  assert.equal((await post('import',{csv,name:'session.csv',previewToken:beforeSync.previewToken},409)).code,'preview_changed');
  assert.equal(synced.history.count,6);assert.equal(synced.broker.linked,true);
  assert.equal(synced.broker.accountKey,broker.key);
  assert.equal((await post('brokersync',{})).history.count,6);
  await writeFile(join(folder,'orders-failed'),'1');
  const staleOrders=await post('checksymbol',{symbol:'XYZ'});
  assert.match(staleOrders.warning,/not refreshed/);
  assert.equal(staleOrders.status,'clear');
  await rm(join(folder,'orders-failed'));
  const hold=join(folder,'pause-orders');
  const previousSnapshot=(await state('marc')).result.received;
  await writeFile(hold,'hold');
  try{
    const request=post('scan',settings,400);
    let snapshot;
    for(let attempt=0;attempt<100;attempt++){
      snapshot=await state('marc');
      if(snapshot.broker.busy && snapshot.progress)break;
      await new Promise(resolve=>setTimeout(resolve,15));
    }
    assert.match(snapshot.progress,/brokerage orders/);
    assert.match((await post('scan',{...settings,min:0},400)).error,/already running/);
    await post('stop',{});
    assert.equal((await request).error,'Scan stopped.');
    snapshot=await state('marc');
    assert.equal(snapshot.result.received,previousSnapshot);
    assert.equal(snapshot.broker.busy,true);
    assert.equal(snapshot.filters.min,settings.min);
  }finally{await rm(hold,{force:true});}
  assert.equal((await scoped('tradestation')).resolvedSymbols,1);
  assert.equal((await state('joe')).broker.linked,false);
  const savedRanges=await post('criteria',{priceMin:11,priceMax:2222,volumeMin:10,volumeMax:500,...avg,universe:'risk',riskLimit:8.52});
  assert.equal(savedRanges.filters.exclude,'FRESH');
  assert.equal(savedRanges.result.rows.length+savedRanges.result.withheld.length,0);
  await stop(); await start();
  const restarted=await (await fetch(base+'/api/state?mode=live')).json();
  assert.equal(restarted.history.count,6); assert.equal(restarted.filters.exclude,'FRESH'); assert.equal(restarted.connected,false);
  assert.equal(restarted.broker.linked,true);
  assert.equal(restarted.filters.priceMax,2222);assert.equal(restarted.filters.volumeMax,500);
  assert.equal(restarted.filters.avgVolumeEnabled,true);assert.equal(restarted.filters.avgVolumeMin,750000);
  assert.equal(restarted.filters.universe,'risk');assert.equal(restarted.filters.riskLimit,8.52);
  assert.equal(restarted.history.permanentCents,350);
  const joeRestarted=await state('joe');
  assert.equal(joeRestarted.profile,'joe');
  assert.equal(joeRestarted.filters.volumeMax,3000000);
  assert.equal(joeRestarted.filters.universe,'new');assert.equal(joeRestarted.filters.riskLimit,0);
  assert.equal(joeRestarted.history.count,2);
  assert.equal(joeRestarted.history.permanentCents,0);
  assert.equal(joeRestarted.filters.exclude,'JOE');
  const joeSells=await (await fetch(base+'/api/trades?mode=live&profile=joe&side=sell')).json();
  assert.equal(joeSells.count,0);
  await stop();
  const joeFile=join(folder,'joe','history.json');
  const original=await readFile(joeFile);
  await writeFile(joeFile,'{');
  await start();
  assert.equal((await fetch(base+'/?profile=joe')).status,200);
  assert.equal((await fetch(base+'/api/state?mode=live&profile=joe')).status,500);
  assert.equal((await state('marc')).history.count,6);
  await writeFile(joeFile,original);
  assert.equal((await state('joe')).history.count,2);
  await t.test('save credentials without a callback, reuse after restart, then forget', {skip:process.platform!=='win32'},async()=>{
    const joe={id:'saved-joe',secret:'test-secret-for-joe'};
    const savedStatus=await post('savecredentials',joe,200,'joe');
    assert.deepEqual(savedStatus,{hasKeys:true,remembered:true});
    const sealed=await readFile(join(folder,'joe','tradestation.dpapi'));
    assert.ok(!sealed.includes(Buffer.from(joe.secret)));
    await post('savecredentials',{id:'half-pair'},400,'joe');
    await stop();await start();
    assert.equal((await state('marc')).remembered,false);
    assert.equal((await state('joe')).remembered,true);
    const signed=new URL((await post('connect',{callbackPort:'app'},200,'joe')).url);
    assert.equal(signed.searchParams.get('client_id'),joe.id);
    const redirect=new URL(base);
    redirect.search=new URLSearchParams({code:'saved-key-check',state:signed.searchParams.get('state')});
    assert.equal((await fetch(redirect,{redirect:'manual'})).status,303);
    assert.equal((await post('disconnect',{},200,'joe')).remembered,true);
    assert.equal((await post('disconnect',{forget:true},200,'joe')).hasKeys,false);
    await stop();await start();
    assert.equal((await state('joe')).remembered,false);
  });
  await t.test('a locked Windows key leaves the ledger available and survives saving a replacement',{skip:process.platform!=='win32'},async()=>{
    const legacy=join(folder,'joe','tradestation.dpapi');
    await stop();await writeFile(legacy,'locked fixture');await start();
    const before=await state('joe');
    assert.equal(before.savedKeyLocked,true);
    assert.equal(before.history.count,2);
    await post('savecredentials',{id:'new-id',secret:'new-secret'},200,'joe');
    await stop();await start();
    assert.equal((await state('joe')).remembered,true);
    const auth=await post('connect',{callbackPort:'app'},200,'joe');
    assert.equal(new URL(auth.url).searchParams.get('client_id'),'new-id');
    const personal=(await readdir(join(folder,'joe'))).find(name=>/^tradestation\.[a-f0-9]+\.dpapi$/.test(name));
    await stop();await writeFile(join(folder,'joe',personal),'damaged personal key');await start();
    const damaged=await state('joe');
    assert.equal(damaged.savedKeyLocked,true);
    assert.equal(damaged.history.count,2);
    assert.equal((await post('savecredentials',{id:'fixed-id',secret:'fixed-secret'},200,'joe')).remembered,true);
    await post('disconnect',{forget:true},200,'joe');
    assert.equal(await readFile(legacy,'utf8'),'locked fixture');
  });
  await t.test('confirmed clear affects only the selected live ledger and permits a clean reimport',async()=>{
    const summary=async profile=>(await fetch(base+'/api/profiles/'+profile+'/recordsummary?mode=live')).json();
    const marc=await state('marc'),joe=await state('joe'),snapshot=await summary('marc');
    await post('clearrecords',{},400);
    await post('clearrecords',{confirmProfile:'joe',version:snapshot.version},400,'joe');
    await post('import',{csv,name:'overlap.csv'});
    await post('clearrecords',{confirmProfile:'marc',version:snapshot.version},400);
    const fresh=await summary('marc'),confirmation={confirmProfile:'marc',version:fresh.version};
    assert.equal(fresh.fills,marc.history.count);
    const sampleClear=await fetch(base+'/api/profiles/marc/clearrecords?mode=sample',{method:'POST',
      headers:{origin:base,'content-type':'application/json'},body:JSON.stringify(confirmation)});
    assert.equal(sampleClear.status,400);
    await post('clearrecords',confirmation);
    await post('clearrecords',confirmation,400);
    await stop();await start();
    const empty=await state('marc');
    assert.equal(empty.history.count,0);assert.equal(empty.history.accounts,0);
    assert.deepEqual(empty.history.open,[]);assert.deepEqual(empty.history.imports,[]);
    assert.equal(empty.broker.linked,false);assert.equal(empty.hasKeys,marc.hasKeys);
    assert.deepEqual(empty.filters,marc.filters);assert.equal((await state('joe')).history.count,joe.history.count);
    const reimport=await post('import',{csv,name:'fresh.csv'});
    assert.equal(reimport.history.count,2);assert.equal(reimport.broker.linked,false);
  });
});
