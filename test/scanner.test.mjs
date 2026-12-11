import test from 'node:test';
import assert from 'node:assert/strict';
import {buildLedger,calendarRiskChanges,exposure,washWindow,watchlist,defaults,criteria} from '../wash.mjs';
import {emptyHistory,mergeStatement,parseStatement} from '../statement.mjs';
import {averageDailyVolume,parseDirectory,readQuote} from '../market.mjs';
import {analysis,tradePage,parseReport} from '../reporting.mjs';
import {coverSettlement,equitySessionDates} from '../settlement.mjs';
import {assumptionSource} from '../assumptions.mjs';
import {retrySeconds,TradeStation} from '../provider.mjs';

const date = day => Date.parse('2026-01-01T15:00:00Z')+day*86400000;
test('rate-limit waits accept seconds or an HTTP date and remain cancellable between attempts',async t=>{
  const now=Date.parse('2026-12-08T12:00:00Z');
  assert.equal(retrySeconds(new Headers({'retry-after':'Tue, 08 Dec 2026 12:05:01 GMT'}),now),301);
  assert.equal(retrySeconds(new Headers({'retry-after':'invalid','x-ratelimit-reset':'301'}),now),301);
  assert.equal(retrySeconds(new Headers({'retry-after':'invalid'}),now),60);
  const broker=new TradeStation(),controller=new AbortController();
  broker.store({access_token:'fixture'});
  t.mock.method(globalThis,'fetch',async()=>new Response('',{status:429,headers:{'retry-after':'301'}}));
  const waits=[];
  await assert.rejects(broker.quotes(['TEST'],controller.signal,until=>{
    waits.push(until);if(until)controller.abort();
  }),{name:'AbortError'});
  assert.ok(waits[0]>Date.now()+300000);
  assert.equal(waits[1],0);
});
function fill(day,qty,price,account='a') {
  return {account,symbol:'ABC',time:date(day),qty,price,opening:qty>0,cents:Math.round(-qty*price*100)};
}
function ledger(fills,day,accounts={a:'taxable'}) {
  return buildLedger({...emptyHistory(),accounts,batches:{fills}},date(day)+10000);
}
const risk = (l,qty) => exposure(l.symbols.get('ABC'),qty).cents;
test('single-symbol checks ignore old losses and report active windows through day 30',()=>{
  const fills=[fill(0,10,10),fill(1,-10,9)];
  const active=washWindow(ledger(fills,31),'ABC');
  assert.equal(active.status,'active');
  assert.equal(active.riskCents,1000);
  assert.equal(active.buyClearDate,'2026-02-02');
  assert.equal(washWindow(ledger(fills,32),'ABC').status,'clear');
  assert.equal(washWindow(ledger(fills,31),'ABC.B').status,'review');
  assert.equal(washWindow(ledger(fills,32),'ABC.B').status,'clear');
  assert.equal(washWindow(ledger([fill(1,-10,9)],2),'ABC').status,'review');
});
test('single-symbol checks preserve both modeled dates and risk bounds',()=>{
  const day=Math.floor(date(0)/86400000);
  const state={reasons:new Set(['Overlapping trades']),outcome:{views:{all:{
    risk:{min:0,max:205},lastLongDay:day,lastShortDay:day+3
  }}}};
  const result=washWindow({hasTaxableFills:true,symbols:new Map([['XYZ',state]])},'XYZ');
  assert.equal(result.status,'active');
  assert.equal(result.minRiskCents,0);assert.equal(result.riskCents,205);
  assert.equal(result.buyClearDate,'2026-02-01');
  assert.equal(result.sellClearDate,'2026-02-04');
  assert.equal(result.clearDate,result.sellClearDate);
});
test('clearance breakdown separates earlier exposure, same-day basis recovery and later trades',()=>{
  const fills=[fill(0,10,10),fill(1,-10,8),fill(2,10,9),fill(2,-10,9.5),fill(3,10,10),fill(4,-10,9)];
  fills[3].time+=1000;
  const h={...emptyHistory(),accounts:{a:'taxable'},batches:{fills}};
  const l=buildLedger(h,date(5));
  const [row]=calendarRiskChanges(h,l,'all',['ABC'],'2026-01-03');
  assert.deepEqual([row.prior,row.change,row.laterChange,row.current],
    [2000,-500,1000,2500].map(n=>({min:n,max:n})));
  const [first]=calendarRiskChanges(h,l,'all',['ABC'],'2026-01-02');
  assert.equal(first.prior.min,0);
  assert.equal(first.change.min,2000);
  const [roth]=calendarRiskChanges(h,l,'roth',['ABC'],'2026-01-03');
  assert.equal(roth.current.min,0);
  assert.equal(roth.change.min,0);
});
test('a modeled Roth window retains its clearance date alongside a separate pending match',()=>{
  const state={reasons:new Set(['Overlapping trades']),outcome:{views:{all:{pending:{max:100},lastLongDay:Math.floor(date(0)/86400000)}}}};
  const l={hasTaxableFills:true,symbols:new Map([['ABC',state]])};
  const {rows,withheld}=watchlist([{symbol:'ABC',spread:1,price:10,volume:1}],l,{...defaults,universe:'roth'});
  assert.equal(rows.length,0);
  assert.equal(withheld[0].roundTripClearDate,'2026-02-01');
  assert.match(withheld[0].reason,/IRA match needs review/);
});
test('profile date assumptions change only the replay and require review when broker evidence changes',()=>{
  const buy=fill(0,4,15,'ts'),sell={...fill(4,-4,12,'ts'),brokerOpened:date(3)};
  const orderKey='ts-order:fixture';
  const h={...emptyHistory(),accounts:{ts:'taxable'},batches:{buy:[buy],[orderKey]:[sell]},tradestation:{account:'ts'},
    issues:[{account:'ts',symbol:'ABC',brokerOrder:orderKey,reason:'TradeStation execution date needs confirmation'}]};
  const source=structuredClone(h);
  const note={symbol:'ABC',description:'Assume the earlier date.',entries:[{source:assumptionSource(sell),accountType:'taxable',orderKey,use:'order-start'}]};
  const replay=buildLedger({...h,assumptions:[note]},date(10));
  assert.equal(replay.fills.at(-1).time,date(3));
  assert.equal(risk(replay,4),1200);
  assert.equal(replay.assumptions[0].active,true);
  assert.deepEqual(h,source);
  assert.ok(buildLedger(h,date(10)).symbols.get('ABC').reasons.size);
  const revised={...h,assumptions:[note],batches:{...h.batches,[orderKey]:[{...sell,cents:sell.cents-1}]}};
  const stale=buildLedger(revised,date(10));
  assert.equal(stale.assumptions[0].active,false);
  assert.ok([...stale.symbols.get('ABC').reasons].some(r=>r.includes('source record changed')));
  const otherIssue={...h,assumptions:[note],issues:[...h.issues,{...h.issues[0],brokerOrder:'another-order'}]};
  assert.ok(buildLedger(otherIssue,date(10)).symbols.get('ABC').reasons.size);
});
test('expanded scanner checks all taxable lot losses, flat inventory, and current risk separately',()=>{
  const quotes=['ABC','ABC.B','NEW'].map(symbol=>({symbol,spread:1,price:10,volume:500}));
  const run=(l,universe,riskLimit=0,exclude='')=>watchlist(quotes,l,criteria({...defaults,universe,riskLimit,exclude})).rows.map(q=>q.symbol);
  const win=ledger([fill(-3,2,10),fill(-1,-2,12)],0);
  assert.deepEqual(run(win,'new'),['NEW']);
  assert.deepEqual(run(win,'noLoss'),['ABC','NEW']);
  assert.deepEqual(run(win,'risk',0,'ABC'),['NEW']);
  assert.deepEqual(run(ledger([fill(-1,2,10)],0),'risk',1000),['NEW']);
  const mixed=[fill(-4,10,8),fill(-3,10,11),fill(0,-20,10)];
  const recent=ledger(mixed,0);
  assert.ok(recent.salePnL.get(recent.fills.at(-1))>0);
  assert.deepEqual(run(recent,'noLoss'),['NEW']);
  assert.deepEqual(run(recent,'risk',9.99),['NEW']);
  assert.deepEqual(run(recent,'risk',10),['ABC','NEW']);
  assert.deepEqual(run(ledger(mixed,31),'noLoss'),['NEW']);
  assert.deepEqual(run(ledger(mixed,31),'risk'),['ABC','NEW']);
  const pending=ledger([shortOpen(-5,5,10),cover(-4,5,11),fill(-3,5,10,'ira'),fill(-2,-5,11,'ira')],0,{a:'taxable',ira:'retirement'});
  assert.deepEqual(run(pending,'risk',1000),['NEW']);
  for(const bad of [-1,'',0.001,Infinity])assert.throws(()=>criteria({...defaults,riskLimit:bad}));
});

test('Roth round-trip scans hold both buy and sell windows across brokers through day 30 ET',()=>{
  const h={...emptyHistory(),accounts:{a:'taxable',ts:'taxable',ira:'retirement'},tradestation:{account:'ts'},
    batches:{fills:[fill(-1,4,12),fill(0,-4,10),fill(1,2,10,'ira'),fill(2,-2,9,'ira'),
      fill(4,3,12,'ts'),fill(5,-3,11,'ts')]}};
  const q=[{symbol:'ABC',spread:1,price:10,volume:100}];
  const filters=criteria({...defaults,universe:'roth',riskLimit:1000});
  const scan=time=>watchlist(q,buildLedger(h,time),filters);
  // The second taxable entry consumes two older loss shares. Its subsequent
  // adjusted loss on sale is the final buy window, including in February.
  const lastMinute=Date.parse('2026-02-06T04:59:59Z');
  assert.equal(scan(lastMinute).withheld[0].buyClearDate,'2026-02-06');
  assert.equal(scan(lastMinute).withheld[0].roundTripClearDate,'2026-02-06');
  assert.deepEqual(scan(lastMinute+1000).rows,q);
  const onlyIra=ledger([fill(-2,2,12,'ira'),fill(-1,-2,10,'ira')],0,h.accounts);
  assert.deepEqual(watchlist(q,onlyIra,filters).withheld,[{symbol:'ABC',reason:'No taxable trades imported'}]);
  const withTaxable=ledger([...onlyIra.fills,{...fill(-3,1,12),symbol:'OTHER'}],0,h.accounts);
  assert.deepEqual(watchlist(q,withTaxable,filters).rows,q);
  const consumed=ledger([fill(-4,2,12),fill(-3,-2,10),fill(-2,2,10,'ira'),fill(-1,-2,10,'ira')],0,h.accounts);
  assert.deepEqual(watchlist(q,consumed,filters).rows,q);
  const shortLoss=ledger([shortOpen(-4,2,10),cover(-3,2,11)],0);
  const shortResult=watchlist(q,shortLoss,filters);
  assert.equal(shortResult.rows.length,0);
  const shortClear=analysis(shortLoss,100).open[0].clearDate;
  assert.equal(shortResult.withheld[0].sellClearDate,shortClear);
  assert.equal(shortResult.withheld[0].roundTripClearDate,shortClear);
  // Model two independent remaining loss slices; either leg may clear last.
  const state=shortLoss.symbols.get('ABC');
  const shortDay=state.losses[0].day;
  for(const offset of [-2,2]){
    state.losses.push({...state.losses[0],short:false,day:shortDay+offset});
    const hold=watchlist(q,shortLoss,filters).withheld[0];
    assert.match(hold.reason,/buy and sell/);
    assert.equal(hold.roundTripClearDate,offset<0?shortClear:hold.buyClearDate);
    state.losses.pop();
  }
  const incomplete=ledger([fill(-1,-1,10)],0);
  assert.deepEqual(watchlist(q,incomplete,filters).withheld,[{symbol:'ABC',reason:'Missing opening lots or earlier fills'}]);
});

test('symbol summary reconciles across all matches and trade tables sort before paging',()=>{
  const fills=[];
  for(let i=0;i<105;i++){
    const symbol='SYM'+String(i).padStart(3,'0');
    fills.push(...[fill(-5,2,200),fill(-4,-2,95+i),fill(-3,1,90,'b')].map(f=>({...f,symbol})));
  }
  const h={...emptyHistory(),accounts:{a:'taxable',b:'retirement'},registrations:{b:'Roth IRA'},batches:{fills}};
  const l=buildLedger(h,date(0)),all=analysis(l,100,h);
  assert.equal(all.matchCount,105);assert.equal(all.matches.length,100);assert.equal(all.bySymbol.length,105);
  const sum=(rows,key)=>rows.reduce((n,r)=>n+r[key],0);
  assert.equal(all.permanentMatches.length,105);
  assert.equal(sum(all.permanentMatches,'cents'),all.permanentCents);
  assert.deepEqual(all.permanentMatches.find(r=>r.symbol==='SYM104'),{
    symbol:'SYM104',sale:date(-4),saleAccount:'Account 1 · Taxable',replacement:date(-3),
    replacementAccount:'Account 2 · Roth IRA',qty:1,cents:100,treatment:'permanent'
  });
  assert.equal(sum(all.bySymbol,'historical'),all.matchedCents);
  assert.equal(sum(all.bySymbol,'permanent'),all.permanentCents);
  assert.equal(sum(all.bySymbol,'buyRisk'),sum(all.open,'cents'));
  assert.equal(sum(analysis(l,100,h,'roth').bySymbol,'buyRisk'),0);
  const read=params=>tradePage(h,l,new URLSearchParams(params));
  const query={sort:'disallowed',direction:'desc',disallowedOnly:'1'};
  const page=read(query),next=read({...query,page:'2'}),last=read({...query,page:'3'});
  const allRows=[...page.rows,...next.rows,...last.rows];
  assert.equal(page.count,105);assert.equal(page.totals.sold,105);assert.equal(new Set(allRows.map(r=>r.symbol)).size,105);
  assert.equal(allRows[0].wash.disallowed,10500);assert.equal(allRows.at(-1).wash.disallowed,100);
  assert.ok(allRows.every((r,i)=>!i || r.wash.disallowed<=allRows[i-1].wash.disallowed));
  assert.equal(read({...query,direction:'asc'}).rows[0].wash.disallowed,100);
  assert.equal(read({sort:'disallowed',direction:'asc'}).rows[0].wash.disallowed,100);
  const rounds=read({view:'rounds',sort:'pnl',direction:'asc'});
  assert.equal(rounds.count,105);assert.equal(rounds.rows[0].pnl,-21000);
  const bySymbol={view:'combined',sort:'disallowed',direction:'desc'};
  const combined=read(bySymbol);
  assert.equal(combined.totals.disallowed,all.matchedCents);
  assert.equal(combined.rows[0].symbol,'SYM000');
  assert.equal(read({...bySymbol,page:'3'}).rows.at(-1).symbol,'SYM104');
});
test('entry caps at the unmatched loss quantity and expires after calendar day 30',()=>{
  const fills=[fill(-10,40,10),fill(0,-40,9.9)];
  assert.equal(risk(ledger(fills,30),100),400);
  assert.equal(risk(ledger(fills,30),20),200);
  assert.equal(risk(ledger(fills,31),100),0);
});
test('preceding replacement shares match in purchase order; adjusted basis survives selling the replacement',()=>{
  const fills=[fill(-50,100,50),fill(-30,15,52),fill(-5,25,51),fill(0,-100,48)];
  assert.equal(risk(ledger(fills,0),100),12000);
  const l=ledger([...fills,fill(1,-40,50)],1);
  assert.equal(risk(l,100),12000+15*400+25*300);
});
test('repurchases across accounts absorb prior losses and carry them into the next sale',()=>{
  const fills=[fill(-5,100,10),fill(-4,-100,9),fill(-3,50,9,'b'),fill(-2,-50,9.40,'b')];
  const l=ledger(fills,0,{a:'taxable',b:'taxable'});
  assert.equal(risk(l,100),8000);
  assert.equal(risk(l,55),5300);
  assert.deepEqual(l.symbols.get('ABC').matches,[{sale:date(-4),saleAccount:'a',replacement:date(-3),replacementAccount:'b',qty:50,cents:5000,treatment:'deferred'}]);
});
test('multi-lot disposal excludes every share sold; gains do not cancel losses',()=>{
  const l=ledger([fill(-3,50,5),fill(-2,50,15),fill(-1,-100,11)],0);
  assert.equal(risk(l,100),20000);
});
test('traded symbols and unresolved records stay out of the fresh-symbol scanner',()=>{
  const q=[{symbol:'ABC',spread:1,price:10,volume:100}];
  for (const fills of [[fill(0,-10,10)],[{...fill(0,-10,10),opening:true}],[fill(0,20,10,'ira')],[{...fill(0,5,10),cents:null}]]) {
    const r=watchlist(q,ledger(fills,0,{a:'taxable',ira:'other-retirement'}),defaults);
    assert.equal(r.rows.length,0); assert.equal(r.withheld.length,1);
  }
});
test('IRA replacements on either boundary consume only matched taxable losses',()=>{
  const accounts={a:'taxable',ira:'retirement'};
  const buys=[fill(-60,100,12),fill(-31,10,10,'ira'),fill(-30,20,10,'ira'),fill(0,-100,10),
    fill(30,40,9,'ira'),fill(31,40,9,'ira')];
  const live=ledger(buys.slice(0,-1),30,accounts);
  const s=live.symbols.get('ABC');
  assert.equal(s.reasons.size,0);
  assert.equal(s.permanentCents,12000);
  assert.deepEqual(s.matches.map(m=>[m.qty,m.treatment]),[[20,'permanent'],[40,'permanent']]);
  assert.ok(s.lots.every(lot=>!lot.adjustment));
  const quote=[{symbol:'ABC',spread:1,price:10,volume:100}];
  assert.equal(watchlist(quote,live,defaults).withheld[0].reason,'Previously traded');
  assert.equal(risk(live,100),8000);
  assert.equal(risk(live,5),1000);
  const expired=ledger(buys,31,accounts);
  assert.equal(expired.symbols.get('ABC').permanentCents,12000);
  assert.equal(risk(expired,100),0);
});
test('IRA sales create no taxable loss and previously matched shares are not reused',()=>{
  const accounts={a:'taxable',ira:'retirement'};
  const fills=[fill(-50,100,10),fill(-3,-60,9),fill(-2,100,8,'ira'),fill(-1,-100,7,'ira'),fill(0,-40,8)];
  const l=ledger(fills,0,accounts);
  assert.equal(l.symbols.get('ABC').permanentCents,6000);
  assert.equal(risk(l,100),8000);
  const clean=ledger([fill(-1,10,10,'ira'),fill(0,-10,9,'ira')],0,accounts);
  assert.equal(risk(clean,100),0);
  assert.equal(watchlist([{symbol:'ABC',spread:1,price:10,volume:100}],clean,defaults).rows.length,0);
});
test('taxable and IRA replacements split one loss in acquisition order',()=>{
  const fills=[fill(-50,100,12),fill(-3,-100,10),fill(-2,60,10),fill(-1,80,10,'ira'),fill(0,-60,10)];
  const s=ledger(fills,0,{a:'taxable',ira:'retirement'}).symbols.get('ABC');
  assert.deepEqual(s.matches.map(m=>[m.qty,m.cents,m.treatment]),[[60,12000,'deferred'],[40,8000,'permanent'],[40,8000,'permanent']]);
  assert.equal(exposure(s,100).cents,4000);
});
test('fresh-symbol scan enforces history, related classes and skips even with legacy settings',()=>{
  const l=ledger([fill(-1,10,10),{...fill(0,-10,10),cents:9999}],0);
  const q=['ABC','ABC.B','XYZ','NEW','LOW'].map(symbol=>({symbol,spread:symbol==='LOW'?0.99:1,price:10,volume:100}));
  const f=criteria({min:1,max:1,qty:100,cap:500,scope:'all',exclude:'XYZ'});
  assert.deepEqual(f,{...defaults,min:1,max:1,exclude:'XYZ'});
  assert.equal(watchlist(q,l,f).withheld.length,3);
  assert.deepEqual(watchlist(q,l,f).rows.map(x=>x.symbol),['NEW']);
  assert.throws(()=>criteria({...f,min:2}));
});
test('price and volume ranges are inclusive and missing quote values stay out',()=>{
  const settings=criteria({...defaults,priceMin:1,priceMax:1500,volumeMin:10});
  const quotes=[[1,10],[1500,3000000],[1,3000001],[1501,10],[0.99,10],[10,9],[10,undefined]];
  const result=watchlist(quotes.map(([price,volume],i)=>({symbol:'S'+i,spread:1,price,volume})),ledger([],0),settings);
  assert.deepEqual(result.rows.map(q=>q.symbol),['S0','S1']);
  for(const change of [{volumeMax:3000001},{volumeMin:1.1},{priceMax:''},{priceMin:1501}])
    assert.throws(()=>criteria({...settings,...change}));
});

test('average volume uses 20 distinct prior daily bars and independent inclusive bounds',()=>{
  const through='2026-12-07';
  const dates=equitySessionDates(through);
  assert.equal(dates.length,20);
  assert.equal(dates[0],'2026-11-09');
  assert.ok(dates.includes('2026-11-11'));
  assert.ok(!dates.includes('2026-11-26'));
  const bars=[...dates,'2026-12-08'].map((d,i)=>({TimeStamp:d+'T21:00:00Z',TotalVolume:String(100+i),BarStatus:'Closed'}));
  assert.equal(averageDailyVolume([...bars.slice(1),{...bars[0],TimeStamp:'2025-01-01'}],through),null);
  assert.equal(averageDailyVolume([{...bars[0],BarStatus:'Open'},...bars.slice(1)],through),null);
  assert.equal(averageDailyVolume([...bars].reverse(),through),109.5);
  assert.equal(averageDailyVolume([...bars,bars[3]],through),109.5);
  assert.equal(averageDailyVolume(bars.slice(1),through),null);
  assert.equal(averageDailyVolume(bars.map((b,i)=>i===3?{...b,TotalVolume:''}:b),through),null);
  const f=criteria({...defaults,avgVolumeEnabled:true,avgVolumeMin:100,avgVolumeMax:101});
  const quotes=[null,0,99.95,100,100.5,101,101.05].map((avgVolume,i)=>({symbol:'X'+i,spread:1,price:10,volume:500,avgVolume}));
  assert.deepEqual(watchlist(quotes,ledger([],0),f).rows.map(q=>q.symbol),['X3','X4','X5']);
  assert.equal(watchlist(quotes,ledger([],0),defaults).rows.length,quotes.length);
  for(const change of [{avgVolumeMin:102},{avgVolumeMax:1.5},{avgVolumeEnabled:'false'}])assert.throws(()=>criteria({...f,...change}));
});
const csv=[
  'Account Statement for TEST (Individual)', '', 'Cash Balance',
  'DATE,TIME,TYPE,DESCRIPTION,AMOUNT,Misc Fees,Commissions & Fees',
  '01/05/26,09:30:01,TRD,BOT +50 ABC @10,-500,,',
  '01/05/26,09:30:01,TRD,BOT +50 ABC @10,-500,,',
  '01/05/26,09:30:35,TRD,SOLD -100 ABC @9.96,996,-0.20,',
  '', 'Account Trade History','Exec Time,Type,Symbol,Side,Qty,Price,Pos Effect',
  '01/05/26 09:30:34,STOCK,ABC,SELL,-100,9.96,TO CLOSE',
  '01/05/26 09:30:01,STOCK,ABC,BUY,+50,10,TO OPEN',
  '01/05/26 09:30:01,STOCK,ABC,BUY,+50,10,TO OPEN',''
].join('\r\n');
test('mixed TOS statements retain stocks and hold identifiable option underlyings',()=>{
  const mixed=csv+'01/05/26 09:30:00,FUTURE,/ESZ26,BUY,+1,5000,TO OPEN\n01/05/26 09:30:00,CALL,OPT,BUY,+1,5,TO OPEN';
  const parsed=parseStatement(mixed);
  assert.equal(parsed.executionRows,5);
  assert.equal(parsed.fills.length,3);
  assert.deepEqual(parsed.issues.map(r=>r.symbol),['OPT']);
  assert.throws(()=>parseStatement(mixed.replace('FUTURE,/ESZ26','STOCK,/ESZ26')),/Unrecognized trade symbol/);
});
test('TOS import reconciles fees, duplicate same-second fills and repeated exports',()=>{
  const statement=parseStatement(csv);
  const history=mergeStatement(emptyHistory(),statement,'first.csv');
  const reimport=mergeStatement(history,parseStatement(csv),'again.csv');
  const l=buildLedger(reimport,date(5));
  assert.equal(l.count,3); assert.equal(risk(l,100),420);
  assert.equal(l.symbols.get('ABC').reasons.size,0);
  assert.throws(()=>mergeStatement(history,parseStatement(csv.replace('SELL,-100','SELL,-99')),'bad.csv'),/disagree/);
  assert.equal(buildLedger(history,date(5)).count,3);
  assert.throws(()=>parseStatement(csv.replaceAll('01/05/26','02/30/26')),/Invalid execution timestamp/);
});

test('confirmed TOS execution sequence takes priority over cash posting order',()=>{
  for(const sellTime of ['09:30:01','09:30:02']){
    const text=[
      'Account Statement for TEST (Individual)','','Cash Balance',
      'DATE,TIME,TYPE,DESCRIPTION,AMOUNT,Misc Fees,Commissions & Fees',
      '01/05/26,09:30:01,TRD,SOLD -100 ABC @9,900,,',
      '01/05/26,09:30:02,TRD,BOT +100 ABC @10,-1000,,',
      '','Account Trade History','Exec Time,Type,Symbol,Side,Qty,Price,Pos Effect',
      '01/05/26 '+sellTime+',STOCK,ABC,SELL,-100,9,TO CLOSE',
      '01/05/26 09:30:01,STOCK,ABC,BUY,+100,10,TO OPEN'
    ].join('\n');
    const h=mergeStatement(emptyHistory(),parseStatement(text),'fixture.csv');
    const l=buildLedger(h,date(5));
    assert.equal(l.symbols.get('ABC').reasons.size,0);
    assert.deepEqual(l.fills.map(f=>f.qty),[100,-100]);
    assert.ok(l.fills[0].postingTime>l.fills[1].postingTime);
    assert.equal(l.salePnL.get(l.fills[1]),-10000);
  }
});

test('a reconciled split buy can supply shares sold before the parent order completed',()=>{
  const csv=[
    'Account Statement for TEST (Roth IRA)','','Cash Balance',
    'DATE,TIME,TYPE,REF #,DESCRIPTION,AMOUNT,Misc Fees,Commissions & Fees',
    '11/24/26,11:36:39,TRD,100,BOT +26 ABC @10,-260,,',
    '11/24/26,11:36:41,TRD,101,SOLD -26 ABC @11,286,,',
    '11/24/26,11:36:47,TRD,100,BOT +24 ABC @10,-240,,',
    '11/24/26,11:36:48,TRD,102,SOLD -24 ABC @11,264,,',
    '','Account Trade History','Exec Time,Type,Symbol,Side,Qty,Price,Pos Effect',
    '11/24/26 11:36:48,STOCK,ABC,SELL,-24,11,TO CLOSE',
    '11/24/26 11:36:47,STOCK,ABC,BUY,+50,10,TO OPEN',
    '11/24/26 11:36:41,STOCK,ABC,SELL,-26,11,TO CLOSE'
  ].join('\n');
  const data=parseStatement(csv),h=mergeStatement(emptyHistory(),data,'split.csv');
  for(const snapshot of [h,mergeStatement(h,data,'overlap.csv')]){
    const l=buildLedger(snapshot,Date.parse('2026-12-08T12:00:00Z'));
    assert.deepEqual(l.fills.map(f=>f.qty),[26,-26,24,-24]);
    assert.equal(l.fills[0].executionTime-l.fills[0].time,8000);
    assert.equal(l.symbols.get('ABC').reasons.size,0);
    assert.equal(l.symbols.get('ABC').lots.length,0);
    assert.equal(l.fillMatches.get(l.fills[1]).openings[0].qty,26);
  }
});

test('a statement reconciles a daily order split one second before a same-second close',()=>{
  const head='Exec Time,Type,Symbol,Side,Qty,Price,Pos Effect';
  const exec=['01/05/26 09:30:03,STOCK,XYZ,SELL,-10,13,TO CLOSE','01/05/26 09:30:02,STOCK,XYZ,BUY,+30,11,TO OPEN','01/05/26 09:30:02,STOCK,XYZ,SELL,-20,11,TO CLOSE'];
  const p=parseStatement(['Account Statement for TEST (Individual)','','Cash Balance','DATE,TIME,TYPE,REF #,DESCRIPTION,AMOUNT,Misc Fees,Commissions & Fees',
    '01/05/26,09:30:01,TRD,100,BOT +20 XYZ @10,-200,,',
    '01/05/26,09:30:02,TRD,101,SOLD -20 XYZ @11,220,-0.01,',
    '01/05/26,09:30:02,TRD,100,BOT +5 XYZ @13,-65,,',
    '01/05/26,09:30:02,TRD,100,BOT +5 XYZ @13,-65,,',
    '01/05/26,09:30:03,TRD,102,SOLD -10 XYZ @13,130,-0.01,','','Account Trade History',head,...exec].join('\n'));
  const day=parseStatement(["Today's Trade Activity for TEST (Individual)",'','Filled Orders',head,...exec].join('\n'));
  const before=mergeStatement(emptyHistory(),day,'daily.csv'),h=mergeStatement(before,p,'statement.csv');
  const l=buildLedger(h,date(6)),r=parseReport(before,h,p,l);
  assert.deepEqual(l.fills.map(f=>f.qty),[20,-20,5,5,-10]);
  assert.equal(l.fills[0].executionTime-l.fills[0].time,1000);
  assert.equal(l.symbols.get('XYZ').reasons.size,0);
  assert.equal(r.audit.pairs[0].paired,30);
  assert.equal(r.additionalPartialFills,2);assert.equal(r.added,2);assert.equal(r.audit.updated,3);
  assert.equal(Math.round(l.salePnL.get(l.fills[1])),1999);
});

test('verified half-cent rounding is distinguished from an unexplained penny discrepancy',()=>{
  const head='Exec Time,Type,Symbol,Side,Qty,Price,Pos Effect',fill='01/05/26 09:30:01,STOCK,XYZ,BUY,+1,10.005,TO OPEN';
  const full=parseStatement(['Account Statement for TEST (Individual)','','Cash Balance','DATE,TIME,TYPE,DESCRIPTION,AMOUNT,Misc Fees,Commissions & Fees',
    '01/05/26,09:30:01,TRD,BOT +1 XYZ @10.005,-10.01,-0.02,','','Account Trade History',head,fill].join('\n'));
  for(const [amount,rounded,variance] of [['10.00',1,0],['10.02',0,1]]){
    const daily=parseStatement(["Today's Trade Activity for TEST (Individual)",'','Filled Orders',head+',Amount',fill+','+amount].join('\n'));
    const before=mergeStatement(emptyHistory(),daily,'daily.csv'),h=mergeStatement(before,full,'statement.csv');
    const [row]=parseReport(before,h,full,buildLedger(h,date(6))).audit.cash;
    assert.equal(row.rounding,rounded);assert.equal(row.variance,variance);assert.equal(row.fees,-2);assert.equal(row.net,-1003);
  }
});

test('preview of an overlapping execution without cash preserves the source counts',()=>{
  const h=mergeStatement(emptyHistory(),parseStatement(csv),'first.csv');
  const incoming=parseStatement(csv.split('\r\n').filter(line=>!line.includes(',TRD,')).join('\r\n'));
  const merged=mergeStatement(h,incoming,'again.csv'),l=buildLedger(merged,date(5));
  const report=parseReport(h,merged,incoming,l);
  assert.equal(report.added,0);assert.equal(report.existing,3);
  assert.equal(report.posted,0);assert.equal(report.reconciled,0);
  assert.equal(l.count,3);assert.equal(risk(l,100),420);
});

test('daily Filled Orders preserve execution order and reconcile once with statements in either import order',()=>{
  const daily=[
    "Today's Trade Activity for TEST (Individual) on 1/5/26 13:00:00",'','Working Orders',
    'Symbol,Qty','WORK,1','','Filled Orders',
    ',,Exec Time,Spread,Side,Qty,Pos Effect,Symbol,Exp,Strike,Type,Price,Net Price,Amount,Price Improvement,Order Type',
    ',,1/5/26 9:30:34,STOCK,SELL,-100,TO CLOSE,ABC,,,STOCK,9.96,9.96,996.00,1.00,LMT',
    ',,1/5/26 9:30:01,STOCK,BUY,+50,TO OPEN,ABC,,,STOCK,10,10,500.00,-,LMT',
    ',,1/5/26 9:30:01,STOCK,BUY,+50,TO OPEN,ABC,,,STOCK,10,10,500.00,-,LMT',
    '','Canceled Orders','Symbol,Qty','CANCEL,10','','Rolling Strategies'
  ].join('\r\n');
  const orders=parseStatement(daily),full=parseStatement(csv);
  assert.equal(orders.account,full.account);
  assert.equal(orders.executionRows,3);
  assert.equal(orders.period,null);
  assert.deepEqual(orders.fills.map(f=>f.grossCents),[-50000,-50000,99600]);
  assert.ok(orders.fills.every(f=>f.cents===null));
  const h=mergeStatement(emptyHistory(),orders,'daily.csv');
  const pending=buildLedger(h,date(6));
  assert.equal(watchlist([{symbol:'ABC',spread:1,price:10,volume:50}],pending,{...defaults,universe:'risk'}).rows.length,0);
  assert.equal(parseReport(emptyHistory(),h,orders,pending).awaitingCash,3);
  assert.deepEqual(tradePage(h,pending,new URLSearchParams()).rows.map(r=>r.action),['Sell','Buy','Buy']);
  for(const [first,second] of [[orders,full],[full,orders],[orders,orders]]){
    const before=mergeStatement(emptyHistory(),first,'first.csv');
    const after=mergeStatement(before,second,'overlap.csv'),ledger=buildLedger(after,date(6));
    const report=parseReport(before,after,second,ledger);
    assert.equal(report.added,0);assert.equal(report.existing,3);assert.equal(ledger.count,3);
    if(first===full || second===full){
      assert.equal(ledger.symbols.get('ABC').reasons.size,0);
      assert.equal(risk(ledger,100),420);
      assert.equal(report.awaitingCash,0);
      const [cash]=report.audit.cash;
      assert.equal(cash.confirmed,3);assert.equal(cash.net,-420);
      assert.equal(cash.fees,-20);assert.equal(cash.gross,-400);assert.equal(cash.variance,0);
      assert.equal(report.audit.updated,first===orders?3:0);
    }
  }
  const short=parseStatement(daily.replaceAll('TO OPEN','TEMP').replaceAll('TO CLOSE','TO OPEN').replaceAll('TEMP','TO CLOSE').replace('996.00','"1,000.00"'));
  const shortHistory=mergeStatement(emptyHistory(),short,'short.csv');
  const actions=tradePage(shortHistory,buildLedger(shortHistory,date(6)),new URLSearchParams()).rows.map(r=>r.action);
  assert.deepEqual(actions,['Sell short','Cover','Cover']);
  assert.equal(short.fills[2].grossCents,100000);
  assert.equal(parseStatement(daily.replace('TEST (Individual)','OTHER (Roth IRA)')).registration,'Roth IRA');
  const taxable=mergeStatement(emptyHistory(),full,'account.csv');
  const roth=parseStatement(csv.replace('TEST (Individual)','OTHER (Roth IRA)').replaceAll('01/05/26','01/06/26'));
  const prior=mergeStatement(taxable,roth,'roth.csv');
  const later=parseStatement(daily.replaceAll('1/5/26','1/7/26'));
  const plusDaily=mergeStatement(prior,later,'later.csv');
  const totals=h=>analysis(buildLedger(h,date(9)),100,h);
  assert.ok(totals(prior).permanentCents>0);
  assert.equal(totals(plusDaily).permanentCents,totals(prior).permanentCents);
  assert.throws(()=>parseStatement(daily.replace('Filled Orders','Unexpected section')),/Filled Orders/);
  assert.throws(()=>parseStatement(daily.replace(/,,1\/5\/26[^\r]+\r\n/g,'')),/section is empty/);
});

test('pairing preview uses saved inventory and infers a forced same-second pair on a flat day',()=>{
  const daily=(account,rows)=>parseStatement([
    "Today's Trade Activity for "+account+" on 1/6/26 16:00:00",'','Filled Orders',
    'Exec Time,Type,Symbol,Side,Qty,Price,Pos Effect,Amount',...rows
  ].join('\n'));
  const saved=daily('A (Individual)',['1/5/26 15:00:00,STOCK,XYZ,BUY,+15,10,TO OPEN,150']);
  const other=daily('B (Roth IRA)',['1/5/26 15:00:00,STOCK,XYZ,BUY,+75,10,TO OPEN,750']);
  const before=mergeStatement(mergeStatement(emptyHistory(),saved,'a.csv'),other,'b.csv');
  const incoming=daily('A (Individual)',[
    '1/6/26 09:30:02,STOCK,XYZ,SELL,-10,12,TO CLOSE,120',
    '1/6/26 09:30:01,STOCK,XYZ,BUY,+50,11,TO OPEN,550',
    '1/6/26 09:30:01,STOCK,XYZ,SELL,-40,12,TO CLOSE,480',
    '1/6/26 09:30:00,STOCK,XYZ,SELL,-15,12,TO CLOSE,180'
  ]);
  const after=mergeStatement(before,incoming,'day.csv');
  const report=parseReport(before,after,incoming,buildLedger(after,date(7)));
  assert.equal(report.audit.pairs.length,1);
  const [row]=report.audit.pairs;
  assert.deepEqual([row.startLong,row.opened,row.closed,row.paired,row.endLong],[15,50,65,65,0]);
  assert.equal(row.exceptions.length,0);
  assert.deepEqual(row.autoPairs.map(p=>[p.openQty,p.closeQty]),[[50,-40]]);
  assert.deepEqual(incoming.fills.map(f=>f.qty),[-15,-40,50,-10]);
  assert.equal(report.audit.cash[0].pending,4);
  assert.equal(report.audit.cash[0].net,0);
});

test('forced daily pair retains fee-adjusted lots across statement overlaps and repeat imports',()=>{
  const executions=[
    '01/05/26 12:45:54,STOCK,XYZ,SELL,-10,12,TO CLOSE',
    '01/05/26 12:45:52,STOCK,XYZ,BUY,+50,10,TO OPEN',
    '01/05/26 12:45:52,STOCK,XYZ,SELL,-40,9,TO CLOSE'
  ];
  const cols='Exec Time,Type,Symbol,Side,Qty,Price,Pos Effect';
  const daily=parseStatement(["Today's Trade Activity for TEST (Individual)",'','Filled Orders',cols+',Amount',
    ...executions.map((f,i)=>f+','+[120,500,360][i])].join('\n'));
  for(const statementOrder of [executions,[executions[0],executions[2],executions[1]]]){
    const full=parseStatement(['Account Statement for TEST (Individual)','','Cash Balance',
      'DATE,TIME,TYPE,DESCRIPTION,AMOUNT,Misc Fees,Commissions & Fees',
      '01/05/26,12:45:52,TRD,BOT +50 XYZ @10,-500,,',
      '01/05/26,12:45:52,TRD,SOLD -40 XYZ @9,360,-0.04,',
      '01/05/26,12:45:54,TRD,SOLD -10 XYZ @12,120,-0.01,','','Account Trade History',cols,...statementOrder].join('\n'));
    for(const order of [[daily,full],[full,daily]]){
      let h=emptyHistory();
      for(const p of [...order,daily]){
        const before=h;h=mergeStatement(before,p,'file.csv');
        const l=buildLedger(h,date(6)),r=parseReport(before,h,p,l);
        assert.equal(l.count,3);assert.equal(r.audit.cash[0].variance,0);
      }
      const l=buildLedger(h,date(6));
      assert.deepEqual(l.fills.map(f=>[f.qty,f.cents]),[[50,-50000],[-40,35996],[-10,11999]]);
      assert.equal(l.symbols.get('XYZ').reasons.size,0);
      assert.equal(l.fillMatches.get(l.fills[1]).openings[0].qty,40);
      assert.equal(l.fillMatches.get(l.fills[2]).openings[0].qty,10);
      assert.equal(Math.round(l.salePnL.get(l.fills[1])),-4004);
    }
  }
});

test('daily inference keeps incomplete and ambiguous sequences for review',()=>{
  const h=emptyHistory();h.accounts.a='taxable';h.accounts.b='retirement';
  const at=date(3);
  const f=(qty,opening,extra={})=>({...fill(3,qty,10),opening,dailyActivity:true,...extra});
  const rows=[f(-40,false),f(50,true),f(-10,false,{time:at+1000})];
  const check=(fills,asOf=at+2000)=>buildLedger({...h,batches:{test:fills}},asOf).fills.filter(r=>r.autoPaired).length;
  assert.equal(check(rows),2);
  assert.equal(check(rows.map(r=>({...r,qty:-r.qty,cents:-r.cents}))),2);
  assert.equal(check(rows,at),0);
  assert.equal(check(rows.slice(0,2)),0);
  assert.equal(check([...rows,f(1,true,{account:'b'})]),0);
  assert.equal(check([f(-40,false),f(25,true),f(25,true),rows[2]]),0);
  assert.equal(check([f(40,true,{time:at-1000}),...rows,f(-40,false,{time:at+2000})]),0);
  assert.equal(check([f(-10,false,{time:at-1000}),...rows]),0);
});

test('orphan cash postings appear in the owning account review and stay out of the scanner',()=>{
  const extra=csv.replace('01/05/26,09:30:35,TRD','01/05/26,09:30:36,TRD,BOT +1 ORPH @10,-10,,\r\n01/05/26,09:30:35,TRD');
  const taxable=mergeStatement(emptyHistory(),parseStatement(extra),'regular.csv');
  const both=mergeStatement(taxable,parseStatement(csv.replace('TEST (Individual)','SECOND (Roth IRA)')),'roth.csv');
  const l=buildLedger(both,date(5));
  for(const scope of ['regular','all'])assert.ok(analysis(l,100,both,scope).review.some(r=>r.symbol==='ORPH'));
  assert.ok(!analysis(l,100,both,'roth').review.some(r=>r.symbol==='ORPH'));
  assert.equal(watchlist([{symbol:'ORPH',price:10,volume:1,spread:1}],l,defaults).withheld.length,1);
});

test('fractional cents aggregate before rounding, and missing numeric quotes fail zero-based ranges',()=>{
  const loss=exposure({losses:[{qty:1,day:0,perShare:1/3}]},1);
  assert.equal(loss.cents,1/3);
  const q={symbol:'XYZ',volume:0,price:1,spread:1};
  for(const key of ['price','volume','spread'])
    assert.equal(watchlist([{...q,[key]:null}],ledger([],0),{...defaults,min:0}).rows.length,0);
  const header='Symbol|Security Name|Test Issue|ETF|Listing Exchange';
  const directory=parseDirectory([header,'ABC|ABC Corp|N|N|Q','ETNA|Leveraged Exchange-Traded Notes|N|N|Q','ETNB|Index ETN|N|N|Q'].join('\n'));
  assert.deepEqual(directory.map(s=>s.symbol),['ABC']);
});

test('cutoffs use source dates in Eastern time and retain gaps between TOS exports',()=>{
  const dated=(start,end)=>parseStatement(csv.replace('(Individual)','(Individual) since '+start+' through '+end));
  let h=emptyHistory();
  for(const [a,b] of [['1/1/26','1/9/26'],['1/8/26','1/12/26'],['1/15/26','1/18/26']])
    h=mergeStatement(h,dated(a,b),'overlap.csv');
  const asOf=Date.parse('2026-02-01T01:00:00Z');
  const report=analysis(buildLedger(h,asOf),100,h,'regular');
  assert.equal(report.lookbackStart,'2026-01-01');
  const [source]=report.sources;
  assert.deepEqual(source.periods,[{start:'2026-01-01',end:'2026-01-12'},{start:'2026-01-15',end:'2026-01-18'}]);
  assert.equal(source.basis,'statement');assert.equal(source.through,'2026-01-18');
  assert.equal(source.cutoff,'2025-12-19');
  delete h.statementPeriods;
  const [legacy]=analysis(buildLedger(h,asOf),100,h).sources;
  assert.equal(legacy.basis,'fills');assert.equal(legacy.through,'2026-01-05');
  assert.equal(dated('1/1/26','2/30/26').period,null);
});

test('statement registration corrects a legacy account without duplicating fills and resists conflicting inputs',()=>{
  const unknown=csv.replace('(Individual)','(Unspecified)');
  const legacy=mergeStatement(emptyHistory(),parseStatement(unknown,undefined,'taxable'),'first.csv');
  const roth=csv.replace('(Individual)','(Roth Contributory...)');
  const parsed=parseStatement(roth);
  const fixed=mergeStatement(legacy,parsed,'first.csv');
  assert.equal(fixed.accounts[parsed.account],'retirement');
  assert.equal(fixed.registrations[parsed.account],'Roth IRA');
  assert.equal(buildLedger(fixed,date(6)).count,3);
  assert.equal(legacy.accounts[parsed.account],'taxable');
  assert.throws(()=>parseStatement(roth,undefined,'taxable'),/Roth IRA/);
  assert.throws(()=>parseStatement(csv.replace('(Individual)','(Roth 401k)')),/manually/);
  assert.throws(()=>mergeStatement(fixed,parseStatement(csv),'different.csv'),/different account type/);
});

test('whole-share ETF executions reconcile, retain their instrument and deduplicate on overlap',()=>{
  const source=csv.replaceAll(',STOCK,',',ETF,');
  let history=emptyHistory();
  for(let i=0;i<2;i++)history=mergeStatement(history,parseStatement(source),'fund.csv');
  const l=buildLedger(history,date(6));
  assert.equal(l.count,3);assert.equal(risk(l,100),420);
  assert.ok(l.fills.every(f=>f.instrument==='ETF'));
  assert.equal(l.symbols.get('ABC').reasons.size,0);
  assert.equal(Object.keys(history.pendingCash).length,0);
});
test('only eligible stock listings and current two-sided quotes pass',()=>{
  const stocks=parseDirectory('Symbol|Security Name|Test Issue|ETF|Listing Exchange\nABC|ABC Inc|N|N|Q\nETF|ABC ETF|N|Y|Q');
  assert.deepEqual(stocks.map(s=>s.symbol),['ABC']);
  const raw={Bid:'10',Ask:'10.45',Last:'10.20',Volume:'10',MarketFlags:{IsDelayed:false}};
  assert.equal(readQuote(raw,stocks[0]).spread,.45);
  assert.equal(readQuote({...raw,MarketFlags:{IsDelayed:true}},stocks[0]),null);
});

const splitCsv = [
  'Account Statement for TEST (Individual)', '', 'Cash Balance',
  'DATE,TIME,TYPE,REF #,DESCRIPTION,AMOUNT,Misc Fees,Commissions & Fees',
  '01/05/26,09:30:01,TRD,101,BOT +50 ABC @10,-500,,',
  '01/05/26,09:30:34,TRD,102,SOLD -30 ABC @9.90,297,-0.11,',
  '01/05/26,09:30:35,TRD,102,SOLD -20 ABC @9.80,196,-0.07,',
  '', 'Account Trade History','Exec Time,Type,Symbol,Side,Qty,Price,Pos Effect',
  '01/05/26 09:30:34,STOCK,ABC,SELL,-50,9.86,TO CLOSE',
  '01/05/26 09:30:01,STOCK,ABC,BUY,+50,10,TO OPEN'
].join('\n');

test('reconciles a split execution using the broker reference, quantity, weighted price and individual fees',()=>{
  const parsed=parseStatement(splitCsv);
  assert.deepEqual(parsed.fills.map(f=>f.cents),[-50000,49282]);
  for (const bad of [splitCsv.replace('102,SOLD -20','103,SOLD -20'),
    splitCsv.replace('-50,9.86','-50,9.87'),splitCsv.replace('-50,9.86','-51,9.86'),
    splitCsv+'\n01/05/26 09:30:35,STOCK,ABC,SELL,-50,9.86,TO CLOSE']) {
    const p=parseStatement(bad);
    assert.ok(p.fills.filter(f=>f.qty<0).every(f=>f.cents===null));
    assert.equal(Object.keys(p.pendingCash).length,2);
  }
});

test('separate cash and execution exports reconcile in either order and only within the same account',()=>{
  const cash=splitCsv.split('\n\nAccount Trade History')[0];
  const executions=splitCsv.split('\n').filter(line=>!line.includes(',TRD,')).join('\n');
  for(const pair of [[cash,executions],[executions,cash]]){
    const before=mergeStatement(emptyHistory(),parseStatement(pair[0]),'first.csv');
    const parsed=parseStatement(pair[1]);
    const next=mergeStatement(before,parsed,'second.csv');
    const l=buildLedger(next,date(6));
    const preview=parseReport(before,next,parsed,l);
    assert.equal(preview.crossPaired,2);assert.equal(preview.earlierCash,0);
    assert.equal(l.count,3);assert.equal(risk(l,50),718);
    assert.equal(l.symbols.get('ABC').reasons.size,0);
    assert.deepEqual(next.pendingCash,{});
    const again=mergeStatement(next,parsed,'second.csv');
    assert.deepEqual(buildLedger(again,date(6)).fills,l.fills);
    const other=mergeStatement(before,parseStatement(pair[1].replace('TEST (Individual)','OTHER (Individual)')),'other.csv');
    assert.ok(buildLedger(other,date(6)).symbols.get('ABC').reasons.size);
  }
});

test('an excess exact cash candidate or incompatible gross stays in review',()=>{
  const row='01/05/26,09:30:01,TRD,101,BOT +50 ABC @10,-500,,';
  for(const text of [splitCsv.replace(row,row+'\n'+row.replace('101,','777,')),splitCsv.replace(row,row.replace('-500','-450'))]){
    const p=parseStatement(text),h=mergeStatement(emptyHistory(),p,'review.csv');
    assert.equal(p.fills[0].cents,null);
    assert.ok(buildLedger(h,date(6)).symbols.get('ABC').reasons.size);
  }
});

test('split shares posted after a summary keep their own fill time',()=>{
  const text=splitCsv.replace('09:30:35,TRD','09:30:45,TRD');
  const h=mergeStatement(emptyHistory(),parseStatement(text),'later.csv'),l=buildLedger(h,date(6));
  assert.deepEqual(l.fills.map(f=>f.qty),[50,-30,-20]);
  assert.equal(l.fills[2].time-l.fills[2].executionTime,11000);
  assert.equal(l.symbols.get('ABC').reasons.size,0);
});

test('an overlapping export clears only the individual cash postings its fills explain, in either import order',()=>{
  const truncated=splitCsv.replace('\n01/05/26 09:30:01,STOCK,ABC,BUY,+50,10,TO OPEN','');
  const extended=splitCsv.replace('01/05/26,09:30:01,TRD,101','01/02/26,09:30:01,TRD,99,BOT +10 XYZ @10,-100,,\n01/05/26,09:30:01,TRD,101');
  const first=mergeStatement(emptyHistory(),parseStatement(truncated),'short.csv');
  assert.equal(parseStatement(truncated).earlierCash,1);
  assert.equal(Object.keys(first.pendingCash).length,1);
  for (const pair of [[truncated,extended],[extended,truncated]]) {
    let history=emptyHistory();
    for (const file of pair) history=mergeStatement(history,parseStatement(file),'same.csv');
    const l=buildLedger(history,date(6));
    assert.deepEqual(Object.values(history.pendingCash),['XYZ']);
    assert.equal(l.symbols.get('ABC').reasons.size,0);
    assert.equal(risk(l,50),718);
    assert.ok(l.symbols.get('XYZ').reasons.size);
  }
});

test('cash history covers earlier dates and later execution detail preserves each priced partial fill exactly once',()=>{
  const marks='\n\nProfits and Losses\nSymbol,Mark Value\nABC,$0.00';
  const cashOnly=splitCsv.split('\n\nAccount Trade History')[0]+marks;
  const confirmed=splitCsv+marks;
  for(const order of [[cashOnly,confirmed],[confirmed,cashOnly]]) {
    let history=emptyHistory();
    for (const csv of order) {
      const statement=parseStatement(csv);
      history=mergeStatement(history,statement,'overlap.csv');
      const ledger=buildLedger(history,date(6));
      assert.equal(ledger.count,3);
      assert.deepEqual(ledger.fills.map(f=>[f.qty,f.price,f.cents]),[[50,10,-50000],[-30,9.9,29689],[-20,9.8,19593]]);
      assert.equal(ledger.symbols.get('ABC').reasons.size,0);
      assert.equal(risk(ledger,50),718);
    }
    assert.ok(buildLedger(history,date(6)).fills.every(f=>!f.cashOnly));
    assert.throws(()=>mergeStatement(history,parseStatement(cashOnly.replace('297,-0.11','297,-0.12')),'changed.csv'),/disagree/);
  }
  const unknown=mergeStatement(emptyHistory(),parseStatement(cashOnly.replace('ABC,$0.00','ABC,$123.00')),'open.csv');
  assert.ok(buildLedger(unknown,date(6)).symbols.get('ABC').reasons.has('Cash trades have an unverified opening position'));
  const short=cashOnly.replace('09:30:01,TRD,101','09:31:01,TRD,101');
  const shortState=buildLedger(mergeStatement(emptyHistory(),parseStatement(short),'short.csv'),date(6)).symbols.get('ABC');
  assert.equal(shortState.reasons.size,0);
  assert.equal(exposure(shortState,50,true).cents,718);
});

const shortOpen=(day,qty,price)=>({...fill(day,-qty,price),opening:true});
const cover=(day,qty,price)=>({...fill(day,qty,price),opening:false});
test('short losses paired with a later IRA sale are pending in both the summary and closing fill',()=>{
  const f=[shortOpen(-5,20,10),cover(0,20,11),fill(2,20,10,'ira'),fill(3,-20,12,'ira')];
  const h={...emptyHistory(),accounts:{a:'taxable',ira:'retirement'},batches:{fills:f}};
  const l=buildLedger(h,date(5)),r=analysis(l,100);
  assert.equal(r.pendingCents,2000);assert.equal(r.basisReview.length,1);
  assert.deepEqual(r.permanentMatches,[]);
  assert.equal(r.permanentCents,0);assert.equal(r.matchedCents,0);
  assert.equal(l.taxResults.get(l.fills[1]).disallowed,0);assert.equal(l.taxResults.get(l.fills[1]).pending,2000);
  const page=tradePage(h,l,new URLSearchParams());
  assert.equal(page.rows[0].wash,null);
  assert.match(page.rows[0].account,/IRA/);
  const covered=page.rows.find(r=>r.action==='Cover');
  assert.deepEqual(covered.openings,[{time:f[0].time,qty:20,price:10,short:true}]);
  assert.deepEqual(covered.pendingSales,[{account:'Account 2 · IRA',time:f[3].time,qty:20,cents:2000}]);
});
test('equal-time covers retain their own FIFO shares and IRA allocations',()=>{
  const fills=[shortOpen(-5,12,10),shortOpen(-4,18,8),cover(0,20,11),cover(0,10,12),fill(2,30,10,'ira'),fill(3,-30,12,'ira')];
  const h={...emptyHistory(),accounts:{a:'taxable',ira:'retirement'},batches:{fills}};
  const l=buildLedger(h,date(5)),covers=tradePage(h,l,new URLSearchParams()).rows.filter(r=>r.action==='Cover');
  const first=covers.find(r=>r.qty===20),second=covers.find(r=>r.qty===10);
  assert.deepEqual(first.openings.map(o=>[o.qty,o.price]),[[12,10],[8,8]]);
  assert.deepEqual(second.openings.map(o=>[o.qty,o.price]),[[10,8]]);
  // The ten short shares still held at the first cover absorb $10 of its loss.
  // Their later cover carries that adjustment into its own pending match.
  assert.equal(first.wash.disallowed,1000);
  assert.deepEqual(first.pendingSales.map(s=>[s.qty,s.cents]),[[10,2600]]);
  assert.deepEqual(second.pendingSales.map(s=>[s.qty,s.cents]),[[10,5000]]);
});
test('FIFO covers allocate prior and subsequent replacement shorts and reduce their proceeds',()=>{
  const fills=[shortOpen(-50,100,10),shortOpen(-5,20,8),cover(0,100,12),shortOpen(3,50,11),cover(5,70,10)];
  const l=ledger(fills,5),s=l.symbols.get('ABC');
  assert.equal(s.reasons.size,0);
  assert.deepEqual(s.matches.map(m=>[m.short,m.qty,m.cents]),[[true,20,4000],[true,50,10000]]);
  assert.equal(exposure(s,1000,true).cents,19000);
  assert.equal(exposure(s,1000).cents,0);
  assert.equal(l.salePnL.get(l.fills.at(-1)),1000);
  const report=analysis(l,100);
  assert.equal(report.open[0].short,true);
  assert.equal(report.matchedCents,14000);
});

test('estimated delivery date skips settlement holidays and short matches include both window boundaries',()=>{
  const day=s=>Date.parse(s)/86400000;
  assert.equal(coverSettlement(day('2026-10-09')),day('2026-10-13'));
  assert.equal(coverSettlement(day('2026-04-02')),day('2026-04-06'));
  assert.equal(coverSettlement(day('2025-01-08')),day('2025-01-09'));
  const f=[shortOpen(-80,100,10),shortOpen(-30,10,7),shortOpen(-29,10,7),cover(0,100,11),shortOpen(31,15,7),shortOpen(32,5,7)];
  const s=ledger(f,32).symbols.get('ABC');
  assert.deepEqual(s.matches.map(m=>m.qty),[10,15]);
});

test('a sale of owned shares replaces a short loss before or after cover and reprices the earlier sale',()=>{
  const earlier=ledger([fill(-10,20,20),fill(-9,-20,20),shortOpen(-8,30,10),cover(0,30,12)],1);
  const m=earlier.symbols.get('ABC').matches[0];
  assert.deepEqual([m.replacementKind,m.qty,m.cents,m.beforeCents,m.afterCents],['stock sale',20,4000,0,-4000]);
  assert.equal(exposure(earlier.symbols.get('ABC'),20).cents,4000);
  const later=ledger([shortOpen(-8,30,10),cover(0,30,12),fill(2,20,20),fill(3,-20,21)],4);
  assert.equal(later.symbols.get('ABC').matches[0].replacementKind,'stock sale');
  assert.equal(exposure(later.symbols.get('ABC'),20).cents,2000);
});

test('revised basis absorbs earlier gains, splits shares and carries only outstanding losses through later sales',()=>{
  const fills=[fill(-50,6,10),fill(-3,-6,11),shortOpen(-2,4,20),cover(0,4,23),
    fill(2,3,8),fill(3,-3,9),fill(5,1,20),fill(6,3,20)];
  const l=ledger(fills,7),r=analysis(l,100);
  assert.equal(r.basisReview.length,0);
  assert.equal(r.repriced.length,1);
  assert.deepEqual([r.repriced[0].repricedShares,r.repriced[0].beforeCents,r.repriced[0].afterCents,r.repriced[0].forwardedAdditional],[4,400,-800,800]);
  assert.equal(r.matchedCents,2300);
  assert.equal(r.carried,500);
  assert.deepEqual(l.taxResults.get(l.fills[1]),{adjustment:1200,disallowed:800});
  assert.deepEqual(l.taxResults.get(l.fills[5]),{adjustment:600,disallowed:300});
  assert.equal(l.salePnL.get(l.fills[1]),600);
  assert.equal(r.open.length,0);
  assert.deepEqual(analysis(ledger(fills,7),100),r);
});

test('a revision increases an existing link once and cannot send a loss back to the same cover',()=>{
  // A loss on the first sale is initially matched to the second purchase.
  const fills=[fill(-50,2,10),fill(-10,-2,9),fill(-8,2,10),fill(-7,-2,15),
    shortOpen(-5,2,10),cover(0,2,13)];
  const l=ledger(fills,1),r=analysis(l,100);
  assert.equal(r.matchedCents,1400);
  assert.equal(r.matchCount,2);
  assert.deepEqual(l.taxResults.get(l.fills[1]),{adjustment:600,disallowed:800});
  assert.deepEqual(l.taxResults.get(l.fills[3]),{adjustment:800,disallowed:0});
  assert.equal(r.carried,0);
  const loop=ledger([fill(-50,4,11),fill(-3,-4,10),shortOpen(-2,4,10),cover(0,4,11),shortOpen(1,4,12)],2);
  const cycleReport=analysis(loop,100);
  assert.equal(cycleReport.matchedCents,1200);
  assert.equal(cycleReport.carried,800);
  assert.equal(cycleReport.repriced.length,0);
});

test('a partial retroactive adjustment reprices every branch of an already split FIFO chain',()=>{
  const rounds=[[7,16,11],[-5,15,10],[1,8,16],[5,11,12],[7,16,8],[4,10,13],[-4,13,13],[5,9,15]];
  const fills=rounds.flatMap(([qty,entry,exit],i)=>[qty,-qty].map((size,j)=>({
    ...fill(0,size,j?exit:entry),opening:j===0,time:date(0)+(2*i+j)*60000
  })));
  const l=ledger(fills,2),r=analysis(l,100);
  // All seven shares of the first sale matched. Its $35 cash loss plus
  // the $24 subsequently assigned to three of those shares must all flow out.
  assert.deepEqual(l.taxResults.get(l.fills[1]),{adjustment:2400,disallowed:5900});
  assert.equal(r.matchedCents,22800);
  assert.equal([...l.taxResults.values()].reduce((n,t)=>n+t.adjustment-t.disallowed,0),0);
});

test('verified cash reversal splits a short cover and a long entry; explicit boxed and missing positions stay identified',()=>{
  const f=[shortOpen(-4,10,10),{...fill(-3,15,11),cashOnly:true,flatEvidence:true},fill(-2,-5,12)];
  const h={...emptyHistory(),accounts:{a:'taxable'},batches:{fills:f}};
  const l=buildLedger(h,date(0));
  const rounds=tradePage(h,l,new URLSearchParams('view=rounds'));
  assert.deepEqual(rounds.rows.map(r=>[r.short,r.shares,r.pnl]),[[false,5,500],[true,10,-1000]]);
  assert.equal(ledger([cover(0,5,10)],1).symbols.get('ABC').reasons.size,1);
  assert.ok(ledger([fill(-1,5,12),shortOpen(0,5,10)],1).symbols.get('ABC').partialBefore);
});

test('combined history counts closed account-level rounds and sums their own confirmed losses',()=>{
  const fills=[fill(-45,10,10),fill(-6,-4,9),fill(-5,-6,9),fill(-4,5,9,'ira'),fill(-3,-5,9,'ira'),
    {...fill(-2,8,10),symbol:'OPEN'},{...fill(-1,-4,9),symbol:'OPEN'},
    {...fill(-1,1,10),symbol:'BAD',cents:null}];
  const h={...emptyHistory(),accounts:{a:'taxable',ira:'retirement'},batches:{fills}};
  const l=buildLedger(h,date(0));
  const read=params=>tradePage(h,l,new URLSearchParams(params));
  const all=read({view:'combined'}),abc=all.rows.find(r=>r.symbol==='ABC');
  const rounds=read({view:'rounds',symbol:'ABC'});
  assert.equal(all.count,3);assert.equal(abc.trades,2);assert.equal(abc.latest,date(-3));
  assert.equal(abc.pnl,-1000);assert.equal(abc.disallowed,500);assert.equal(abc.pending,0);
  assert.equal(abc.disallowed,rounds.rows.reduce((n,r)=>n+r.disallowed,0));
  const open=all.rows.find(r=>r.symbol==='OPEN'),bad=all.rows.find(r=>r.symbol==='BAD');
  assert.equal(open.trades,0);assert.equal(open.latest,null);assert.equal(open.disallowed,0);
  assert.equal(analysis(l,100,h).bySymbol.find(r=>r.symbol==='OPEN').historical,400);
  assert.equal(bad.disallowed,null);assert.ok(bad.review);
  assert.deepEqual(read({view:'combined',disallowedOnly:1}).rows.map(r=>r.symbol),['ABC']);
  const expected=analysis(l,100,h).open.filter(r=>r.symbol==='ABC').map(r=>r.clearDate).sort().at(-1);
  assert.equal(abc.clearDate,expected);
});

test('combined history separates pending IRA allocations and uses the latest active settlement-based window',()=>{
  const fills=[shortOpen(-5,20,10),cover(0,20,11),fill(2,5,10,'ira'),fill(3,-5,12,'ira')];
  const h={...emptyHistory(),accounts:{a:'taxable',ira:'retirement'},batches:{fills}};
  const l=buildLedger(h,date(4)),r=tradePage(h,l,new URLSearchParams({view:'combined'})).rows[0];
  const a=analysis(l,100,h);
  assert.equal(r.trades,2);assert.equal(r.disallowed,0);assert.equal(r.pending,500);
  assert.equal(r.clearDate,a.open.find(x=>x.short).clearDate);
});

test('annual reports preserve cross-year basis, IRA matches, calendar windows and closing-year round trips',()=>{
  const h={...emptyHistory(),accounts:{a:'taxable',ira:'retirement'},registrations:{ira:'Roth IRA'}};
  const at=(day,time)=>Date.parse(day+'T'+time+'Z');
  const leg=(day,time,qty,price,account='a',symbol='ABC')=>({...fill(0,qty,price,account),time:at(day,time),symbol});
  const rows=[leg('2026-12-30','15:00',10,12),leg('2026-12-31','15:00',-10,10),
    leg('2026-12-31','16:00',2,10,'a','OVR'),leg('2027-01-04','15:00',4,11,'ira'),
    leg('2027-01-04','16:00',-2,13,'a','OVR')];
  h.batches={batch:rows};
  const l=buildLedger(h,at('2027-01-05','17:00'));
  const annual=(year,scope='all')=>analysis(l,100,h,scope,undefined,year);
  const prev=annual('2026'),next=annual('2027'),all=annual('all');
  assert.equal(prev.permanentCents,800);assert.equal(next.permanentCents,0);
  assert.equal(prev.matches[0].replacement,rows[3].time);
  assert.equal(annual('2026','roth').permanentCents,800);
  assert.deepEqual(prev.open,next.open);assert.deepEqual(next.open,all.open);
  assert.equal(next.open[0].clearDate,'2027-01-31');assert.equal(next.riskCents,1200);
  assert.deepEqual(prev.sources[0].fillYears['2026'],{first:rows[0].time,last:rows[2].time});
  const trades=(year,view)=>tradePage(h,l,new URLSearchParams({year,view}));
  assert.equal(trades('2026','fills').count,3);assert.equal(trades('2027','fills').count,2);
  assert.equal(trades('2026','rounds').count,1);assert.equal(trades('2027','rounds').rows[0].entry,rows[2].time);
  assert.equal(trades('2027','combined').totals.pnl,600);
  assert.equal(trades('2028','combined').count,0);assert.throws(()=>trades('x','fills'),/tax year/);
});
test('annual modeled totals include zero for sequences without a match and use short completion year',async()=>{
  const {collectOutcome}=await import('../outcome.mjs');
  const h={...emptyHistory(),accounts:{a:'taxable',ira:'retirement'},registrations:{ira:'Roth IRA'}};
  const match={sale:Date.parse('2026-12-31T15:00Z'),replacement:Date.parse('2027-01-04T15:00Z'),
    saleAccount:'a',replacementAccount:'ira',cents:200,treatment:'permanent'};
  const outcome={count:0,views:{}};
  const state={lots:[],losses:[],matches:[match]};
  collectOutcome(outcome,state,h);
  collectOutcome(outcome,{...state,matches:[{...match,short:true,completion:'2027-01-04',treatment:'IRA sale · review'}]},h);
  assert.deepEqual(outcome.years.all['2026'].permanent,{min:0,max:200});
  assert.deepEqual(outcome.years.roth['2027'].pending,{min:0,max:200});
  assert.deepEqual(outcome.years.all['2026'].pending,{min:0,max:0});
});

test('available loss years include short settlement in a year without fills',()=>{
  const h={...emptyHistory(),accounts:{a:'taxable'}};
  h.batches={yearEnd:[
    {...fill(0,1,10),time:Date.parse('2021-12-01T15:00Z')},
    {...fill(0,-1,11),time:Date.parse('2021-12-10T15:00Z')},
    {...fill(0,-1,10),opening:true,time:Date.parse('2021-12-15T15:00Z')},
    {...fill(0,1,11),opening:false,time:Date.parse('2021-12-31T15:00Z')}
  ]};
  const l=buildLedger(h,Date.parse('2022-02-15T15:00Z'));
  const report=analysis(l,100,h);
  assert.deepEqual(Object.keys(report.sources[0].fillYears),['2021']);
  assert.deepEqual(report.lossYears,['2022']);
  assert.equal(analysis(l,100,h,'all',undefined,'2022').matchedCents,100);
});
