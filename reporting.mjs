import { afterWindow, exposure } from './wash.mjs';
import { importAudit } from './import-audit.mjs';
import { tradeDate, shiftDate, alignExecutionPair } from './statement.mjs';
import { accountInScope, exact, lossYear } from './outcome.mjs';

export function accountLabel(history,account) {
  const type=history.registrations?.[account] || ({taxable:'Taxable',retirement:'IRA','other-retirement':'Other retirement'})[history.accounts[account]];
  return (account===history.tradestation?.account?'TradeStation':'Account '+(Object.keys(history.accounts).indexOf(account)+1))+' · '+type;
}

function recordsNeeded(state,issues,fills,label) {
  const needs=[];
  if([...state.reasons].some(reason=>reason.startsWith('Daily trade activity')))
    needs.push({record:'Import the same account’s TOS Account Statement with Cash Balance covering the daily executions.'});
  if([...state.reasons].some(reason=>reason.includes('holdings across accounts') || reason.includes('short in another account')))
    needs.push({record:'Broker short-cover delivery or loan detail and long-lot history for the overlapping positions across accounts.'});
  const partial=issues.filter(i=>i.reason.includes('partial, corrected or complex'));
  if(partial.length)needs.push({record:'TradeStation execution report with individual fills, prices, fees and any corrections for '+partial.length+' flagged order'+(partial.length===1?'':'s')+'.'+
    (partial.some(i=>!i.orderFrom && !i.orderThrough)?' The saved sync has no timestamp for some flagged orders.':''),
    intervals:partial.filter(i=>i.orderFrom || i.orderThrough).map(i=>({from:i.orderFrom,through:i.orderThrough}))});
  for(const issue of partial.filter(i=>i.orderId)){
    const details=(issue.legs||[]).map(l=>[l.side,l.position,l.filled!=null?l.filled+' shares':null,l.price!=null?'at $'+l.price:null].filter(Boolean).join(' '));
    if(issue.reportedPrice!=null)details.push('order average $'+issue.reportedPrice);
    if(issue.reportedFee!=null)details.push('reported fee $'+issue.reportedFee);
    needs.push({record:['TradeStation order '+issue.orderId,issue.status,...details].filter(Boolean).join(' · ')});
  }
  if(issues.some(i=>i.reason.includes('execution date needs confirmation'))){
    const intervals=fills.filter(f=>f.instrument==='TradeStation order summary' && (
      !Number.isFinite(f.brokerOpened) || f.brokerOpened>f.time || tradeDate(f.brokerOpened)!==tradeDate(f.time)))
      .map(f=>({from:f.brokerOpened,through:f.time,shares:Math.abs(f.qty)}));
    needs.push({record:'TradeStation confirmation showing each fill’s execution date, quantity, price and fees.',intervals});
  }
  const conflict=state.conflictFill;
  if(conflict)needs.push({record:label(conflict.account)+' '+(conflict.qty<0?'sale':'purchase')+' confirmation and realized-lot detail. The broker marked it as opening while the account held an opposite position. Confirm which shares it closed or opened.',
    intervals:[{from:conflict.time,shares:Math.abs(conflict.qty)}]});
  for(const kind of ['cross','sequence']){
    const windows=(state.reviewWindows || []).filter(w=>w.kind===kind);
    if(windows.length)needs.push({
      record:kind==='cross'?'Compare execution timestamps across the listed accounts. For a same-second tie, obtain finer timestamps or a confirmed execution sequence.':
        'TradeStation itemized fills with execution time or sequence, order ID, side, shares, price and fees.',
      intervals:windows.map(w=>({from:w.from,through:w.through,accounts:w.accounts.map(label)}))
    });
  }
  if(!needs.length)needs.push({record:'Broker executions and position history covering the issue shown for this symbol.'});
  return needs;
}

function reportYear(value){
  if(value==null || value==='all')return 'all';
  if(!/^[1-9]\d{3}$/.test(value))throw Error('Choose a four-digit tax year or All years.');
  return value;
}
const yearIncludes=(year,time)=>year==='all' || tradeDate(time).startsWith(year+'-');
export function analysis(ledger, qty, history, scope='all', checkedAt=history?.tradestation?.syncedAt, year='all') {
  if (!['all','regular','roth','tradestation'].includes(scope)) throw Error('Unknown analysis account.');
  year=reportYear(year);
  const lossYears=new Set();
  function includeMatch(match){
    const matchYear=lossYear(match);
    lossYears.add(matchYear);
    return year==='all' || matchYear===year;
  }
  const inScope=account=>accountInScope(history,scope,account);
  const label=account=>history?accountLabel(history,account):account;
  const sourceIssues=Map.groupBy(history?.issues || [],i=>i.symbol);
  const datedOrders=Map.groupBy(ledger.fills.filter(f=>f.brokerOpened!==undefined),f=>f.symbol);
  const open=[], matches=[], replacements=[], review=[],repriced=[],basisReview=[],bySymbol=[],aggregatePermanentRows=[];
  const additionalRanges=Object.fromEntries(['risk','permanent','pending','historical','carried'].map(key=>[key,{min:0,max:0}]));
  const modeledMatchCount={min:0,max:0};
  let outcomeSymbols=0,aggregateRisk=0;
  const modeledWindows=[];
  const modeledExposure={min:0,max:0};
  let carried=0, matchedCents=0, permanentCents=0,partialSymbols=0,shortMatchCount=0,pendingCents=0;
  let symbolCount=0,first=null,last=null;
  const sources=new Map(Object.keys(history?.accounts || {}).filter(inScope).map(account=>[account,{
    label:label(account),broker:account===history.tradestation?.account,
    periods:history.statementPeriods?.[account] || [],fillYears:{},first:null,last:null
  }]));
  for(const f of ledger.fills)if(inScope(f.account) && f.time<=ledger.asOf){
    first??=f.time;last=f.time;
    const source=sources.get(f.account);
    if(source){
      source.first??=f.time;source.last=f.time;
      const range=source.fillYears[tradeDate(f.time).slice(0,4)]??={first:f.time};
      range.last=f.time;
    }
  }
  for (const [symbol,s] of ledger.symbols) {
    if(scope!=='all' && ![...s.accounts].some(inScope))continue;
    symbolCount++;
    if (s.reasons.size) {
      for(const matchYear of Object.keys(s.outcome?.years?.[scope]??{}))lossYears.add(matchYear);
      let outcome=s.outcome?.views[scope];
      if(outcome && year!=='all'){
        const zeros={min:0,max:0};
        const annual=s.outcome.years?.[scope]?.[year];
        outcome={...outcome,...Object.fromEntries(['historical','permanent','pending','matchCount'].map(k=>[k,annual?.[k]??zeros]))};
      }
      const prefix=year==='all' && s.prefix && {before:s.prefix.before,permanent:s.prefix.views[scope].permanent};
      review.push({symbol,reason:[...s.reasons].join(' · '),partialBefore:s.partialBefore,outcome:s.outcome?.views[scope],prefix,
        needed:recordsNeeded(s,sourceIssues.get(symbol)||[],datedOrders.get(symbol)||[],label)});
      if(outcome){
        outcomeSymbols++;
        const total={symbol,outcome,partial:true};
        bySymbol.push(total);
        // Component bounds can come from different sequences. Use the total in each replay.
        const included=(exact(outcome.risk)?outcome.risk.min:0)+(exact(outcome.permanent)?outcome.permanent.min:0);
        for(const bound of ['min','max'])modeledExposure[bound]+=outcome.exposure[bound]-included;
        if(outcome.risk.max>0){
          const day=Math.max(outcome.lastLongDay??-Infinity,outcome.lastShortDay??-Infinity);
          modeledWindows.push({symbol,modeled:true,action:outcome.buy.max && outcome.sell.max?'Buy or sell':outcome.buy.max?'Buy':'Sell or short',
            clearDate:afterWindow(day),buyClearDate:outcome.lastLongDay==null?null:afterWindow(outcome.lastLongDay),
            sellClearDate:outcome.lastShortDay==null?null:afterWindow(outcome.lastShortDay),cents:outcome.risk.min,maxCents:outcome.risk.max});
        }
        for(const bound of ['min','max'])modeledMatchCount[bound]+=outcome.matchCount[bound];
        for(const key of Object.keys(additionalRanges)){
          const range=outcome[key];
          if(!exact(range)){
            additionalRanges[key].min+=range.min;
            additionalRanges[key].max+=range.max;
          }else if(key==='risk')aggregateRisk+=range.min;
          else if(key==='permanent'){total.permanent=range.min;permanentCents+=range.min;}
          else if(key==='pending'){total.pending=range.min;pendingCents+=range.min;}
          else if(key==='historical'){total.historical=range.min;matchedCents+=range.min;}
          else {total.carried=range.min;carried+=range.min;}
        }
        for(const m of s.outcome.iraMatches??[]){
          if(!includeMatch(m))continue;
          if(!inScope(m.saleAccount) && !inScope(m.replacementAccount))continue;
          const row={...m,symbol,saleAccount:label(m.saleAccount),replacementAccount:label(m.replacementAccount)};
          if(m.treatment==='permanent')aggregatePermanentRows.push(row);
          else basisReview.push(row);
        }
        continue;
      }
      if(!s.partialBefore)continue;
      partialSymbols++;
    }
    const total={symbol,historical:0,permanent:0,pending:0,carried:0,buyRisk:0,shortRisk:0,partial:!!s.reasons.size};
    bySymbol.push(total);
    for (const match of s.matches) {
      if(!includeMatch(match))continue;
      if(!inScope(match.saleAccount) && !inScope(match.replacementAccount))continue;
      const row={...match,symbol,saleAccount:label(match.saleAccount),replacementAccount:label(match.replacementAccount)};
      if(match.treatment==='IRA sale · review'){
        basisReview.push(row);pendingCents+=match.cents;total.pending+=match.cents;continue;
      }
      if(match.treatment==='permanent'){permanentCents+=match.cents;total.permanent+=match.cents;}
      total.historical+=match.cents;
      matches.push(row);
      matchedCents+=match.cents;
      if(match.short)shortMatchCount++;
      if(match.repricedShares)repriced.push(row);
    }
    if(s.reasons.size)continue;
    for (const lot of s.lots) {
      if (!lot.adjustment || !inScope(lot.account)) continue;
      const adjustment=lot.qty*lot.adjustment;
      carried+=adjustment;
      total.carried+=adjustment;
      replacements.push({symbol,short:lot.short,time:lot.time,shares:lot.qty,adjustment,basis:lot.basis});
    }
    for(const short of [false,true]) {
      const losses=s.losses.filter(l=>!!l.short===short && inScope(l.account));
      const shares=losses.reduce((n,l)=>n+l.qty,0);
      if(!shares)continue;
      const full=exposure({losses},shares,short);
      total[short?'shortRisk':'buyRisk']=full.cents;
      open.push({symbol,short,shares,cents:full.cents,entryCents:exposure({losses},qty,short).cents,
        first:losses[0].time,last:losses.at(-1).time,clearDate:full.matches.map(m=>m.until).sort().at(-1)});
    }
  }
  open.sort((a,b)=>b.cents-a.cents || a.symbol.localeCompare(b.symbol));
  for(const source of sources.values()){
    const period=source.periods.at(-1);
    const lastFill=source.last==null?null:tradeDate(source.last);
    if(source.broker && checkedAt){
      source.checkedAt=checkedAt;source.requestedSince=history.tradestation.since;
      source.through=tradeDate(checkedAt);source.basis='sync';
    }else if(period && (!lastFill || lastFill<=period.end)){
      source.through=period.end;source.basis='statement';
    }else{
      source.through=lastFill;source.basis='fills';
    }
    source.cutoff=source.through?shiftDate(source.through,-30):null;
  }
  matches.sort((a,b)=>Math.max(b.sale,b.replacement)-Math.max(a.sale,a.replacement));
  replacements.sort((a,b)=>b.adjustment-a.adjustment);
  repriced.sort((a,b)=>b.replacement-a.replacement || b.sale-a.sale);
  const riskCents=aggregateRisk+open.reduce((sum,row)=>sum+row.cents,0);
  const baseExposure=riskCents+permanentCents;
  return {year,lossYears:[...lossYears].sort(),open,replacements,matches:matches.slice(0,100),matchCount:matches.length,carried,matchedCents,permanentCents,review,
    totalExposure:year==='all'?{min:baseExposure+modeledExposure.min,max:baseExposure+modeledExposure.max}:null,
    riskCents,additionalRanges,outcomeSymbols,modeledWindows,modeledMatchCount,
    permanentMatches:[...matches.filter(match=>match.treatment==='permanent'),...aggregatePermanentRows],
    bySymbol:bySymbol.filter(t=>t.outcome || t.historical || t.pending || t.carried || t.buyRisk || t.shortRisk)
      .sort((a,b)=>(b.outcome?.historical.max??b.historical??0)-(a.outcome?.historical.max??a.historical??0) || a.symbol.localeCompare(b.symbol)),
    first,last,scope,sources:[...sources.values()],lookbackStart:shiftDate(tradeDate(ledger.asOf),-30),
    resolvedSymbols:symbolCount-review.length,partialSymbols,repriced,basisReview,pendingCents,shortMatchCount,asOf:ledger.asOf};
}

function sortedPage(rows,query,fields,defaultKey) {
  const requested=query.get('sort');
  const key=Object.hasOwn(fields,requested)?requested:defaultKey;
  const direction=query.get('direction')==='asc'?1:-1;
  const value=fields[key];
  rows.reverse(); // Newest execution first for equal sort values.
  rows.sort((a,b)=>{
    const x=value(a),y=value(b);
    if(x==null || y==null)return Number(x==null)-Number(y==null);
    return direction*(typeof x==='string'?x.localeCompare(y):x-y);
  });
  const pages=Math.max(1,Math.ceil(rows.length/40));
  const page=Math.min(pages,Math.max(1,parseInt(query.get('page'),10)||1));
  return {rows:rows.slice((page-1)*40,page*40),count:rows.length,page,pages};
}

function reportedSide(fill){
  if(fill.qty>0)return fill.opening?'Buy':'Cover';
  return fill.opening?'Sell short':'Sell';
}

export function tradePage(history,ledger,query) {
  const year=reportYear(query.get('year'));
  const symbol=(query.get('symbol') || '').trim().toUpperCase();
  const symbolMatches=name=>query.get('exact')==='1' ? name===symbol : name.includes(symbol);
  const side=query.get('side') || 'all';
  const day=query.get('date') || '';
  if(query.get('view')==='combined')return combinedPage(history,ledger,query,symbolMatches,year);
  if(query.get('view')==='rounds')return roundTripPage(history,ledger,query,symbolMatches,day,year);
  const disallowedOnly=query.get('disallowedOnly')==='1';
  const totals={shares:0,bought:0,sold:0,pnl:0,resolvedSales:0,unresolvedSales:0};
  function pnlFor(f) {
    const s=ledger.symbols.get(f.symbol);
    if (s.reasons.size && !(f.time<s.partialBefore)) return null;
    return ledger.salePnL.get(f) ?? null;
  }
  const rows=[];
  const labels=new Map(Object.keys(history.accounts).map(a=>[a,accountLabel(history,a)]));
  for (const f of ledger.fills) {
    if(!symbolMatches(f.symbol) || !yearIncludes(year,f.time) || (side==='buy' && f.qty<0) || (side==='sell' && f.qty>0) || (day && tradeDate(f.time)!==day))continue;
    const pnl=pnlFor(f),state=ledger.symbols.get(f.symbol);
    const wash=pnl===null || history.accounts[f.account]!=='taxable'?null:ledger.taxResults.get(f);
    if(disallowedOnly && !(wash?.disallowed>0))continue;
    const reason=state.reasons.size && !(f.time<state.partialBefore)?[...state.reasons].join(' · '):'';
    const closing=ledger.closingQty.get(f);
    const action=closing && closing<Math.abs(f.qty)?(f.qty>0?'Cover / buy':'Sell / short'):
      reason && f.dailyActivity?reportedSide(f):
      reason?null:closing?(f.qty>0?'Cover':'Sell'):(f.qty>0?'Buy':'Sell short');
    rows.push({fill:f,time:f.time,symbol:f.symbol,qty:f.qty,price:f.price,cents:f.cents,pnl,wash,action,reason,
      account:labels.get(f.account),instrument:f.instrument,assumedUse:f.assumedUse,partialFill:f.partialFill,dailyActivity:f.dailyActivity,autoPaired:f.autoPaired,grossCents:f.grossCents,opening:f.opening,cashOnly:!!f.cashOnly,postingTime:f.postingTime,executionTime:f.executionTime});
    totals.shares+=Math.abs(f.qty);
    if (f.qty>0) totals.bought++; else totals.sold++;
    if (ledger.salePnL.has(f) || (!f.cashOnly && f.opening===false) || (f.cashOnly && ledger.symbols.get(f.symbol).reasons.size)) {
      if (pnl===null) totals.unresolvedSales++;
      else {totals.resolvedSales++; totals.pnl+=pnl;}
    }
  }
  const page=sortedPage(rows,query,{time:r=>r.time,symbol:r=>r.symbol,side:r=>r.action||(r.qty>0?'Buy':'Sell'),
    shares:r=>Math.abs(r.qty),price:r=>r.price,cash:r=>r.cents,pnl:r=>r.pnl,adjustment:r=>r.wash?.adjustment,
    disallowed:r=>r.wash?.pending && !r.wash.disallowed?null:r.wash?.disallowed,
    after:r=>r.wash && !r.wash.pending?r.pnl-r.wash.adjustment+r.wash.disallowed:null,account:r=>r.account},'time');
  page.rows=page.rows.map(({fill,...row})=>{
    const detail=!row.reason && ledger.fillMatches.get(fill);
    if(detail){
      row.openings=detail.openings;
      row.pendingSales=detail.pending.map(m=>({account:labels.get(m.replacementAccount),time:m.replacement,qty:m.qty,cents:m.cents}));
    }
    return row;
  });
  return {...page,totals,year};
}

function completedRoundTrips(history,ledger,symbolMatches) {
  const active=new Map(), closed=[];
  function addLeg(f,qty,cents,wash) {
    const key=f.account+'|'+f.symbol;
    let round=active.get(key);
    if(!round) {
      round={symbol:f.symbol,short:qty<0,account:accountLabel(history,f.account),entry:f.time,position:0,shares:0,
        buyValue:0,sellValue:0,pnl:0,fills:0,disallowed:0,pending:0};
      active.set(key,round);
    }
    if(qty>0){round.shares+=qty;round.buyValue+=f.price*qty;}
    else round.sellValue+=f.price*-qty;
    round.position+=qty;round.pnl+=cents;round.fills++;
    round.disallowed+=wash?.disallowed || 0;
    round.pending+=wash?.pending || 0;
    if(round.position!==0)return;
    active.delete(key);
    closed.push({symbol:round.symbol,short:round.short,account:round.account,entry:round.entry,exit:f.time,shares:round.shares,fills:round.fills,
      buy:round.buyValue/round.shares,sell:round.sellValue/round.shares,pnl:round.pnl,disallowed:round.disallowed,pending:round.pending});
  }
  for(const f of ledger.fills) {
    const s=ledger.symbols.get(f.symbol);
    if(!symbolMatches(f.symbol) || (s.reasons.size && !(f.time<s.partialBefore)))continue;
    const closing=ledger.closingQty.get(f)||0;
    const wash=ledger.taxResults.get(f);
    if(closing && closing<Math.abs(f.qty)){
      const end=Math.sign(f.qty)*closing, cash=f.cents*end/f.qty;
      addLeg(f,end,cash,wash);addLeg(f,f.qty-end,f.cents-cash);
    }else addLeg(f,f.qty,f.cents,wash);
  }
  return closed;
}

function roundTripPage(history,ledger,query,symbolMatches,day,year) {
  const outcome=query.get('outcome') || 'all';
  const closed=completedRoundTrips(history,ledger,symbolMatches).filter(r=>
    yearIncludes(year,r.exit) && (!day || tradeDate(r.exit)===day) && (outcome==='all' || outcome===(r.pnl>0?'win':r.pnl<0?'loss':'flat')));
  const totals={pnl:0,shares:0,wins:0,duration:0};
  for(const r of closed){totals.pnl+=r.pnl;totals.shares+=r.shares;totals.wins+=Number(r.pnl>0);totals.duration+=r.exit-r.entry;}
  return {year,...sortedPage(closed,query,{symbol:r=>r.symbol,side:r=>r.short?'Short':'Long',exit:r=>r.exit,duration:r=>r.exit-r.entry,
    shares:r=>r.shares,entryPrice:r=>r.short?r.sell:r.buy,exitPrice:r=>r.short?r.buy:r.sell,pnl:r=>r.pnl,disallowed:r=>r.disallowed,fills:r=>r.fills,account:r=>r.account},'exit'),totals};
}

function combinedPage(history,ledger,query,symbolMatches,year){
  const activeSymbols=year==='all'?null:new Set(ledger.fills.filter(f=>yearIncludes(year,f.time)).map(f=>f.symbol));
  const symbols=new Map();
  for(const [symbol,state] of ledger.symbols){
    if(!symbolMatches(symbol) || (activeSymbols && !activeSymbols.has(symbol)))continue;
    const unknown=state.reasons.size>0 && !state.partialBefore;
    const view=state.outcome?.views.all;
    const latestDay=view?Math.max(view.lastLongDay??-Infinity,view.lastShortDay??-Infinity):
      state.reasons.size?-Infinity:state.losses.reduce((latest,l)=>Math.max(latest,l.day),-Infinity);
    const clearDate=Number.isFinite(latestDay)?afterWindow(latestDay):null;
    symbols.set(symbol,{symbol,trades:unknown?null:0,latest:null,pnl:unknown?null:0,
      disallowed:unknown?null:0,pending:unknown?null:0,clearDate,modeledWindow:!!view,partialBefore:state.partialBefore,
      review:[...state.reasons].join(' · ')});
  }
  for(const r of completedRoundTrips(history,ledger,symbolMatches)){
    if(!yearIncludes(year,r.exit))continue;
    const s=symbols.get(r.symbol);
    s.trades++;s.latest=r.exit;s.pnl+=r.pnl;s.disallowed+=r.disallowed;s.pending+=r.pending;
  }
  const rows=[...symbols.values()].filter(r=>query.get('disallowedOnly')!=='1' || r.disallowed>0);
  const totals={trades:0,pnl:0,disallowed:0,pending:0};
  for(const row of rows)for(const key of Object.keys(totals))totals[key]+=row[key]??0;
  return {year,...sortedPage(rows,query,{symbol:r=>r.symbol,trades:r=>r.trades,latest:r=>r.latest,
    pnl:r=>r.pnl,disallowed:r=>r.disallowed,pending:r=>r.pending,clearDate:r=>r.clearDate},'latest'),totals};
}

export function parseReport(before,after,statement,ledger) {
  const {fills,executionRows,cashRows}=statement;
  const recorded=new Set(Object.keys(before.cashDetails || {}));
  for (const batch of Object.values(before.batches)) for (const f of batch)
    for (const id of f.cashIds || []) recorded.add(id);
  const postings=Object.values(statement.cashDetails || {});
  const pairedHere=new Set(fills.flatMap(f=>f.cashIds || []));
  let crossPaired=0,upgradedSummaries=0,additionalPartialFills=0;
  const incomingIds=new Set(Object.keys(statement.cashDetails || {}));
  for(const [key,batch] of Object.entries(after.batches)){
    if(batch[0]?.account!==statement.account)continue;
    const prior=alignExecutionPair(batch,before.batches[key]);
    batch.forEach((f,i)=>{
      const previous=prior?.[i];
      if(previous && !previous.cashIds?.length && f.cashIds?.length){
        const fresh=f.cashIds.filter(id=>!recorded.has(id)).length;
        if(fresh){upgradedSummaries++;additionalPartialFills+=fresh-1;}
      }
      if(f.cashIds?.length && !previous?.cashIds?.length && !pairedHere.has(f.cashIds[0])){
        crossPaired++;
        for(const id of f.cashIds)incomingIds.add(id);
      }
    });
  }
  const names=new Set([...fills,...postings,...statement.issues].map(f=>f.symbol).concat(Object.values(statement.pendingCash || {})));
  const issues=[...names].flatMap(symbol=>[...ledger.symbols.get(symbol).reasons].map(reason=>({symbol,reason})));
  const times=[...fills,...postings,...Object.values(statement.unmatchedDetails || {})].map(f=>f.time).sort((a,b)=>a-b);
  let summaries=0,knownSummaries=0,awaitingCash=0;
  for(const [key,batch] of Map.groupBy(fills,f=>[f.account,f.symbol,f.time].join('|'))){
    const merged=alignExecutionPair(batch,after.batches[key]);
    batch.forEach((f,i)=>{
      if(f.cents!==null)return;
      const ids=merged?.[i]?.cashIds;
      if(ids?.length){for(const id of ids)incomingIds.add(id);}
      else {summaries++;if(before.batches[key]?.[i])knownSummaries++;if(merged?.[i]?.cents===null)awaitingCash++;}
    });
  }
  const existing=[...incomingIds].filter(id=>recorded.has(id)).length+knownSummaries+upgradedSummaries;
  const records=incomingIds.size+summaries;
  const inPeriod=new Set(statement.unpairedInPeriod || []);
  const earlierCash=Object.keys(statement.pendingCash || {}).filter(id=>after.pendingCash?.[id] && !inPeriod.has(id)).length;
  return {account:accountLabel(after,statement.account),registration:statement.registration,period:statement.period,daily:statement.daily,awaitingCash,
    audit:importAudit(before,after,statement,ledger),
    correctedType:!!before.accounts[statement.account] && before.accounts[statement.account]!==statement.accountType,executionRows,cashRows,
    fills:fills.length,skipped:executionRows-fills.length,added:records-existing,additionalPartialFills,existing,earlierCash,
    recovered:statement.recovered,posted:postings.length,crossPaired,unsupportedCash:statement.unsupportedCash,
    reconciled:fills.filter(f=>f.cents!==null).length,symbols:names.size,first:times[0],last:times.at(-1),issues,
    sample:[...fills].sort((a,b)=>b.time-a.time).slice(0,5).map(f=>({symbol:f.symbol,time:f.time,qty:f.qty,
      price:f.price,cents:f.cents,grossCents:f.grossCents,action:reportedSide(f)}))};
}
