import test from 'node:test';
import assert from 'node:assert/strict';
import {orderUpdates,mergeOrders} from '../brokerage.mjs';
import {emptyHistory} from '../statement.mjs';
import {buildLedger,watchlist,defaults} from '../wash.mjs';
import {analysis,tradePage} from '../reporting.mjs';

const at=Date.parse('2026-12-07T15:00:00Z');
const account='ts:fixture';
const order={AccountID:'test',OrderID:'1',Legs:[{Symbol:'XYZ',AssetType:'STOCK',BuyOrSell:'Buy',ExecQuantity:'5',OpenOrClose:'Open'}],
  Currency:'USD',Status:'FLL',ClosedDateTime:'2026-12-07T14:45:00Z',OpenedDateTime:'2026-12-07T14:44:59Z',FilledPrice:'12.34',CommissionFee:'0.05'};
function merge(history,rows,registration='Taxable'){
  return mergeOrders(history,account,registration,{orders:new Map(rows.map(o=>[o.OrderID,o])),since:'2024-12-08'},at);
}
test('a full sync widens the recorded history range even without new orders',()=>{
  const sync=(h,since)=>mergeOrders(h,account,'Taxable',{orders:new Map(),since},at);
  const recent=sync(emptyHistory(),'2026-12-01');
  const full=sync(recent,'2024-12-08');
  assert.equal(full.tradestation.since,'2024-12-08');
  assert.equal(sync(full,'2026-12-02'),full);
});

test('routing charges and rebates flow through partial fills into taxable losses',()=>{
  const buy={...order,CommissionFee:'0',UnbundledRouteFee:'0.75'};
  const sell={...order,OrderID:'2',Status:'FLP',CommissionFee:'0',UnbundledRouteFee:'0.25',
    Legs:[{...order.Legs[0],BuyOrSell:'Sell',OpenOrClose:'Close'}],OpenedDateTime:order.ClosedDateTime,ClosedDateTime:'2026-12-07T14:45:01Z'};
  const report=rows=>analysis(buildLedger(merge(emptyHistory(),rows),at),100);
  assert.equal(Math.round(report([buy,sell]).riskCents),100);
  assert.equal(Math.round(report([buy,{...sell,UnbundledRouteFee:'-0.10'}]).riskCents),65);
  assert.equal(merge(emptyHistory(),[{...sell,UnbundledRouteFee:'invalid'}]).issues.length,1);
});

test('an order start without a time zone cannot establish an execution window',()=>{
  const h=merge(emptyHistory(),[{...order,OpenedDateTime:order.OpenedDateTime.replace('Z','')}]);
  assert.ok(h.issues.some(i=>i.reason.includes('execution date needs confirmation')));
  assert.equal(analysis(buildLedger(h,at),100,h).review.length,1);
});
test('an isolated equal-share round trip from flat resolves in either import order',()=>{
  const close={...order,OrderID:'2',Legs:[{...order.Legs[0],BuyOrSell:'Sell',OpenOrClose:'Close'}]};
  const check=rows=>buildLedger(merge(emptyHistory(),rows),at).symbols.get('XYZ').reasons;
  for(const rows of [[close,order],[order,close]]){
    const l=buildLedger(merge(emptyHistory(),rows),at);
    assert.equal(l.symbols.get('XYZ').reasons.size,0);
    assert.deepEqual(l.fills.map(f=>f.qty),[5,-5]);
    assert.equal(l.fillMatches.get(l.fills[1]).openings[0].qty,5);
    assert.ok(Math.abs(l.salePnL.get(l.fills[1])+10)<1e-7);
  }
  assert.ok(check([close]).has('Missing opening lots or earlier fills'));
});
test('same-time buys clear only while all possible sequences agree on replacement identity',()=>{
  const h=emptyHistory(),time=Date.parse(order.ClosedDateTime);
  h.accounts.a='taxable';
  const buy={account:'a',symbol:'XYZ',qty:5,price:10,cents:-5000,opening:true,time};
  h.batches.a=[buy];
  const linked=merge(h,[order]);
  assert.equal(buildLedger(linked,at).symbols.get('XYZ').reasons.size,0);
  const earlier={...buy,time:time-86400000};
  linked.batches.a=[earlier,{...earlier,time:earlier.time+1000,qty:-5,price:9,cents:4500,opening:false},buy];
  const l=buildLedger(linked,at),r=analysis(l,100,linked);
  assert.equal(r.review.length,1);
  assert.ok(r.review[0].needed.some(n=>n.record.includes('across') && n.intervals[0].accounts.length===2));
  assert.equal(r.matchCount,0);
});
test('paginated history and current orders produce one latest record per order',async()=>{
  const paths=[];
  const provider={async brokerage(path){
    const u=new URL(path,'https://example.invalid');paths.push(u);
    if(u.pathname.endsWith('/orders'))return {Orders:[order]};
    if(u.searchParams.has('nextToken'))return {Orders:[{...order,OrderID:'2'}]};
    return {Orders:[{...order,Status:'FPR'}],NextToken:'abc +/='};
  }};
  const {orders}=await orderUpdates(provider,'test',0);
  assert.equal(orders.size,2);assert.equal(orders.get('1').Status,'FLL');
  assert.equal(paths[1].searchParams.get('nextToken'),'abc +/=');
  assert.ok(paths[0].searchParams.get('since'));assert.ok(!paths[2].searchParams.has('since'));
  await assert.rejects(orderUpdates({brokerage:async()=>({Orders:[],NextToken:'same'})},'test',0),/page token/);
  await assert.rejects(orderUpdates({brokerage:async()=>({Orders:[{...order,AccountID:'other'}]})},'test',0),/account/);
});
test('partial orders stay in review until completed; corrected orders replace the original amounts',()=>{
  const partial=merge(emptyHistory(),[{...order,Status:'FPR'}]);
  assert.equal(partial.issues.length,1);
  assert.equal(partial.issues[0].orderId,'1');
  assert.equal(partial.issues[0].legs[0].filled,5);
  assert.equal(partial.issues[0].reportedFee,0.05);
  assert.equal(watchlist([{symbol:'XYZ',spread:1,price:10,volume:100}],buildLedger(partial,at),defaults).withheld.length,1);
  const filled=merge(partial,[order]);
  assert.equal(filled.issues.length,0);
  assert.equal(buildLedger(filled,at).fills[0].cents,-6175);
  assert.equal(merge(filled,[order]),filled);
  const corrected=merge(filled,[{...order,FilledPrice:'12.30'}]);
  assert.equal(buildLedger(corrected,at).count,1);
  assert.equal(buildLedger(corrected,at).fills[0].cents,-6155);
  assert.equal(corrected.imports.length,1);
  const invalid=merge(corrected,[{...order,CommissionFee:undefined}]);
  assert.equal(invalid.issues.length,1);assert.equal(buildLedger(invalid,at).count,0);
});
test('final partial fills post only executed shares and replace earlier snapshots by order ID',()=>{
  const partial={...order,Status:'FLP',Legs:[{...order.Legs[0],QuantityOrdered:'100',ExecQuantity:'3'}]};
  const working=merge(emptyHistory(),[{...partial,Status:'FPR'}]);
  const h=merge(working,[partial]);
  assert.equal(h.issues.length,0);
  const [fill]=buildLedger(h,at).fills;
  assert.deepEqual([fill.qty,fill.cents,fill.partialFill],[3,-3707,true]);
  assert.equal(merge(h,[partial]),h);
  const replacement=merge(h,[order]);
  assert.equal(buildLedger(replacement,at).count,1);
  assert.equal(buildLedger(replacement,at).fills[0].qty,5);
  for(const change of [{Status:'COR'},{Currency:'CAD'},{CommissionFee:null},
    {Legs:[{...partial.Legs[0],ExecQuantity:0}]},{Legs:[...partial.Legs,{AssetType:'STOCKOPTION'}]}]){
    const rejected=merge(h,[{...partial,...change}]);
    assert.ok(rejected.issues.length);
    assert.equal(buildLedger(rejected,at).count,0);
  }
});

test('a single-share overnight sale keeps its agreed dollars and clears after the latest possible window',()=>{
  const buy={...order,Legs:[{...order.Legs[0],ExecQuantity:'1'}],OpenedDateTime:'2026-11-20T15:00:00Z',ClosedDateTime:'2026-11-20T15:01:00Z'};
  const sell={...order,OrderID:'2',OpenedDateTime:'2026-11-24T15:00:00Z',ClosedDateTime:'2026-11-25T15:00:00Z',
    FilledPrice:'7.34',Legs:[{...buy.Legs[0],BuyOrSell:'Sell',OpenOrClose:'Close'}]};
  const h=merge(emptyHistory(),[sell,buy]);
  const quote=[{symbol:'XYZ',price:10,volume:1,spread:1}];
  const run=date=>{
    const ledger=buildLedger(h,Date.parse(date+'T18:00:00Z'));
    return [analysis(ledger,100,h),watchlist(quote,ledger,{...defaults,universe:'roth'})];
  };
  const [r,scan]=run('2026-12-08');
  const withRoth=structuredClone(h);
  withRoth.accounts.ira='retirement';
  withRoth.registrations.ira='Roth IRA';
  withRoth.batches.ira=[{account:'ira',symbol:'XYZ',time:Date.parse('2026-11-27T15:00:00Z'),qty:5,price:11,cents:-5500,opening:true}];
  const modeledLedger=buildLedger(withRoth,at);
  for(const scope of ['all','tradestation','roth']){
    const report=analysis(modeledLedger,100,withRoth,scope);
    assert.equal(report.permanentCents,510);
    assert.equal(report.matchedCents,510);
    assert.deepEqual(report.modeledMatchCount,{min:1,max:1});
    assert.deepEqual(report.totalExposure,{min:510,max:510});
  }
  // The Roth buy is inside the lookback on only one of the two possible loss dates.
  withRoth.batches.ira[0].time=Date.parse('2026-10-25T15:00:00Z');
  const alternatives=analysis(buildLedger(withRoth,at),100,withRoth);
  assert.deepEqual(alternatives.additionalRanges.permanent,{min:0,max:510});
  assert.deepEqual(alternatives.additionalRanges.risk,{min:0,max:510});
  assert.deepEqual(alternatives.totalExposure,{min:510,max:510});
  assert.equal(r.riskCents,510);
  assert.equal(r.modeledWindows[0].clearDate,'2026-12-26');
  assert.equal(scan.withheld[0].roundTripClearDate,'2026-12-26');
  assert.equal(r.matchCount,0);
  const [boundary,held]=run('2026-12-25');
  assert.deepEqual(boundary.additionalRanges.risk,{min:0,max:510});
  assert.deepEqual(boundary.totalExposure,{min:0,max:510});
  assert.equal(boundary.modeledWindows[0].buyClearDate,'2026-12-26');
  assert.equal(boundary.modeledWindows[0].sellClearDate,null);
  assert.equal(boundary.riskCents,0);
  assert.equal(held.withheld.length,1);
  const boundaryLedger=buildLedger(h,Date.parse('2026-12-25T18:00:00Z'));
  const combined=tradePage(h,boundaryLedger,new URLSearchParams({view:'combined'})).rows[0];
  assert.equal(combined.clearDate,boundary.modeledWindows[0].clearDate);
  assert.equal(combined.modeledWindow,true);
  const atLimit=limit=>watchlist(quote,boundaryLedger,{...defaults,universe:'risk',riskLimit:limit});
  assert.equal(atLimit(5.10).rows[0].riskCents,510);
  assert.equal(atLimit(5.09).rows.length,0);
  assert.equal(run('2026-12-26')[1].rows.length,1);
  const ledger=buildLedger(h,at);
  assert.equal(analysis(ledger,100,h,'regular').riskCents,0);
  assert.equal(analysis(ledger,100,h,'tradestation').riskCents,510);
  assert.equal(watchlist(quote,ledger,defaults).rows.length,0);
  const blocked=merge(h,[{...sell,Status:'COR',OrderID:'3'}]);
  assert.equal(analysis(buildLedger(blocked,at),100,blocked).outcomeSymbols,0);
  const multi=[buy,sell].map(o=>({...o,Legs:[{...o.Legs[0],ExecQuantity:'2'}]}));
  const uncertain=merge(emptyHistory(),multi),multiLedger=buildLedger(uncertain,at);
  const unresolved=analysis(multiLedger,100,uncertain);
  assert.equal(unresolved.outcomeSymbols,0);
  assert.match(unresolved.review[0].needed[0].record,/each fill/);
  assert.equal(watchlist(quote,multiLedger,{...defaults,universe:'roth'}).rows.length,0);
});
test('TradeStation replacement match appears in both participating views and once in the combined ledger',()=>{
  const h=emptyHistory();h.accounts.a='taxable';
  h.batches.a=[
    {account:'a',symbol:'XYZ',qty:5,price:10,cents:-5000,opening:true,time:at-7200000},
    {account:'a',symbol:'XYZ',qty:-5,price:9,cents:4500,opening:false,time:at-3600000}];
  const linked=merge(h,[order],'Roth IRA'),ledger=buildLedger(linked,at);
  const checked=Date.parse('2026-12-09T01:00:00Z');
  const [source]=analysis(ledger,100,linked,'tradestation',checked).sources;
  assert.equal(source.through,'2026-12-08');assert.equal(source.cutoff,'2026-11-08');
  assert.equal(source.last,Date.parse(order.ClosedDateTime));assert.equal(source.checkedAt,checked);
  for(const scope of ['all','regular','tradestation']){
    const r=analysis(ledger,100,linked,scope);
    assert.equal(r.matchCount,1);assert.equal(r.permanentCents,500);
    assert.equal(r.matches[0].replacementAccount,'TradeStation · Roth IRA');
  }
  assert.equal(analysis(ledger,100,linked,'roth').matchCount,0);
  const corrected=merge(linked,[order],'Taxable');
  assert.equal(analysis(buildLedger(corrected,at),100,corrected,'tradestation').carried,500);
});
