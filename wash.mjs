import { calculateBasis } from './basis.mjs';
import { canonical, ledgerFills, tradeDate } from './statement.mjs';
import { resolveOrderSequence, overnightOutcome } from './order-sequence.mjs';
import { accountInScope, collectOutcome } from './outcome.mjs';
import { pairDailyTies } from './daily-pairing.mjs';
import { applyAssumptions } from './assumptions.mjs';

const dayNumber = date => Date.parse(date+'T00:00:00Z') / 86400000;
export const afterWindow = day => new Date((day+31)*86400000).toISOString().slice(0,10);
const stateFor = () => ({lots:[], losses:[], matches:[], reasons:new Set(), accounts:new Set(), fillCount:0, permanentCents:0,hadTaxableLoss:false});
export function buildLedger(history, asOf = Date.now()) {
  const adjusted=applyAssumptions(history,ledgerFills(history));
  const ledger=replayFills(adjusted.history,adjusted.fills,asOf);
  ledger.assumptions=adjusted.reviews;
  return ledger;
}

function replayFills(history,sourceFills,asOf) {
  const fills=pairDailyTies(sourceFills,history,asOf), verified=new Set(),evidence=new Map(),swaps=new Map();
  const issues=Map.groupBy(history.issues,i=>i.symbol),cashBlocked=new Set(Object.values(history.pendingCash || {}));
  const broker=history.tradestation?.account;
  if(broker)for(const [symbol,rows] of Map.groupBy(fills,f=>f.symbol)){
    if(!rows.some(f=>f.account===broker) || rows.some(f=>f.time>asOf))continue;
    // Source-order comparisons cannot resolve unverified cash chronology.
    if(rows.some((f,i)=>i && f.time===rows[i-1].time && f.account===rows[i-1].account &&
        !!f.cashOnly!==!!rows[i-1].cashOnly))continue;
    const replay=seq=>calculateLedger({...history,issues:[],pendingCash:{}},asOf,seq,new Set([symbol]),true);
    const flags=issues.get(symbol)||[];
    const overnight=flags.length && !cashBlocked.has(symbol) && overnightOutcome(rows,broker,replay,history,flags);
    const result=overnight || resolveOrderSequence(rows,broker,replay,cashBlocked.has(symbol) || flags.length>0,history,asOf);
    let prefix;
    if(!cashBlocked.has(symbol) && flags.length && flags.every(i=>i.reason.includes('partial, corrected or complex') && Number.isFinite(i.orderFrom))){
      const before=Math.min(...flags.map(i=>i.orderFrom));
      const prior=rows.filter(f=>f.time<before);
      if(prior.length){
        const sequence=resolveOrderSequence(prior,broker,replay,false,history,asOf);
        let outcome=sequence?.outcome;
        if(!sequence || sequence.ordered){
          const state=replay(sequence?.ordered??prior).symbols.get(symbol);
          if(!state.reasons.size){
            outcome={count:0,views:{}};
            collectOutcome(outcome,state,history);
          }
        }
        if(outcome)prefix={before,views:outcome.views};
      }
    }
    if(!result && !prefix)continue;
    evidence.set(symbol,{...result,prefix});
    if(result?.ordered){
      verified.add(symbol);
      result.ordered.forEach((f,i)=>{if(f!==rows[i])swaps.set(rows[i],f);});
    }
  }
  // Reorder only equal-time slots within the same symbol. Other symbols keep
  // their chronological positions in execution history and reporting.
  const ledger=calculateLedger(history,asOf,fills.map(f=>swaps.get(f)??f),verified);
  for(const [symbol,result] of evidence){
    const state=ledger.symbols.get(symbol);
    if(state.reasons.size){
      state.reviewWindows=result.windows??[];
      state.prefix=result.prefix;
      state.conflictFill??=result.positionConflict;
      if(result.outcome && !state.partialBefore)state.outcome=result.outcome;
      for(const reason of result.additionalReasons??[])state.reasons.add(reason);
    }
  }
  return ledger;
}

// Value all three fill sets on the same date so a window aging out is
// never reported as a gain or a reduction caused by that day's trading.
export function calendarRiskChanges(history,ledger,scope,symbols,day) {
  const selected=new Set(symbols);
  const adjusted=applyAssumptions(history,ledgerFills(history));
  const before=[],through=[],onDay=new Set(),later=new Set();
  for(const fill of adjusted.fills){
    if(!selected.has(fill.symbol) || fill.time>ledger.asOf)continue;
    const date=tradeDate(fill.time);
    if(date<day)before.push(fill);
    if(date<=day)through.push(fill);
    if(date===day)onDay.add(fill.symbol);
    if(date>day)later.add(fill.symbol);
  }
  const source={...adjusted.history,issues:adjusted.history.issues.filter(i=>selected.has(i.symbol)),
    pendingCash:Object.fromEntries(Object.entries(history.pendingCash??{}).filter(([,symbol])=>selected.has(symbol)))};
  const end=later.size?replayFills(source,through,ledger.asOf):ledger;
  const start=onDay.size?replayFills(source,before,ledger.asOf):end;
  function risk(snapshot,symbol){
    const state=snapshot.symbols.get(symbol);
    if(state?.reasons.size)return state.outcome?.views[scope]?.risk??null;
    const cents=(state?.losses??[]).reduce((n,l)=>n+(accountInScope(history,scope,l.account)?l.qty*l.perShare:0),0);
    return {min:cents,max:cents};
  }
  const zero={min:0,max:0};
  function difference(a,b){
    return a && b ? {min:b.min-a.max,max:b.max-a.min} : null;
  }
  return symbols.map(symbol=>{
    const current=risk(ledger,symbol);
    const closing=later.has(symbol)?risk(end,symbol):current;
    const prior=onDay.has(symbol)?risk(start,symbol):closing;
    return {symbol,prior,change:onDay.has(symbol)?difference(prior,closing):zero,
      laterChange:later.has(symbol)?difference(closing,current):zero,current};
  });
}

function calculateLedger(history,asOf,fills,verified,proof=false) {
  const symbols = new Map();
  const get = symbol => {
    if (!symbols.has(symbol)) symbols.set(symbol,stateFor());
    return symbols.get(symbol);
  };
  for (const item of history.issues) {
    const s=get(item.symbol);s.reasons.add(item.reason);s.accounts.add(item.account);
  }
  const tosAccounts=Object.keys(history.accounts).filter(a=>a!==history.tradestation?.account);
  for (const [id,symbol] of Object.entries(history.pendingCash || {})){
    const s=get(symbol);
    const owner=history.pendingCashAccounts?.[id] ?? history.cashDetails?.[id]?.account ?? (tosAccounts.length===1?tosAccounts[0]:null);
    if(owner)s.accounts.add(owner);
    s.reasons.add(owner?'Cash trade without a matching execution':'Unmatched cash trade · account unknown in older import');
  }
  const salePnL = new Map(), closingQty = new Map(), taxResults = new Map(), groups = new Map();
  const fillMatches=new Map();
  let first = null, last = null;
  const lastBySymbol = new Map();
  for (const [order,f] of fills.entries()) {
    const s = get(f.symbol);
    s.accounts.add(f.account);
    s.fillCount++;
    if (!proof && f.time > asOf) { s.reasons.add('Execution later than scan time'); continue; }
    first ??= f.time;
    last = f.time;
    const previous = lastBySymbol.get(f.symbol);
    if(!verified.has(f.symbol) && previous && f.brokerOpened!=null && (previous.time>f.brokerOpened || previous.time===f.time))
      s.reasons.add('Overlapping TradeStation order times · verify individual executions');
    if (!verified.has(f.symbol) && previous?.time === f.time && previous.account !== f.account) s.reasons.add('Cross-account execution order is ambiguous');
    if(previous?.time===f.time && previous.account===f.account && !!previous.cashOnly!==!!f.cashOnly)
      s.reasons.add('Cash-only and confirmed executions share a timestamp · verify execution order');
    lastBySymbol.set(f.symbol,f);
    const accountType = history.accounts[f.account];
    if(f.splitTimingReview)s.reasons.add('Split cash fill shares a timestamp with another execution · verify broker sequence');
    if (!['taxable','retirement'].includes(accountType)) s.reasons.add('Unsupported account type');
    if (f.cashOnly && !f.flatEvidence) s.reasons.add('Cash trades have an unverified opening position');
    if(f.dailyActivity && f.cents===null){
      if(!s.reasons.size && previous && previous.time<f.time)s.partialBefore=f.time;
      s.reasons.add('Daily trade activity · import the overlapping TOS Account Statement with Cash Balance to confirm fees');
    }else if (f.cents === null || f.qty*f.cents >= 0) s.reasons.add('Unreconciled cash amount or fees');
    if (s.reasons.size) continue;
    const day = dayNumber(tradeDate(f.time));
    const shortClose=f.qty>0;
    const opposite=s.lots.filter(l=>l.account===f.account && l.short===shortClose).reduce((n,l)=>n+l.qty,0);
    const qty=Math.abs(f.qty);
    if(!f.cashOnly && f.opening && opposite) {
      s.conflictFill=f;
      s.partialBefore=f.time;
      s.reasons.add('Opening trade against an existing opposite position · verify boxed shares and delivery');continue;
    }
    if(!f.cashOnly && !f.opening && opposite<qty) {
      // A close can be listed first when the broker timestamps both order summaries
      // in the same second. Keep that sequence unresolved without assuming a lost fill.
      if(f.brokerOpened!=null){
        let sameSecondOpening=0;
        for(let i=order+1;i<fills.length && fills[i].time===f.time;i++){
          const next=fills[i];
          if(next.account===f.account && next.symbol===f.symbol && next.opening && next.qty*f.qty<0)
            sameSecondOpening+=Math.abs(next.qty);
        }
        if(opposite+sameSecondOpening>=qty){
          s.reasons.add('Overlapping TradeStation order times · verify individual executions');continue;
        }
      }
      s.reasons.add('Missing opening lots or earlier fills');continue;
    }
    const closing=Math.min(opposite,qty),opening=qty-closing;
    if(opening && f.qty<0 && (accountType==='retirement' || s.lots.some(l=>l.account!==f.account && !l.short &&
      !(f.assumedShortFor && f.assumedShortFor===l.entry.fill.assumedLongFor)))) {
      s.reasons.add('Verify short-sale delivery and offsetting holdings across accounts');continue;
    }
    if(opening && f.qty>0 && s.lots.some(l=>l.account!==f.account && l.short)) {
      s.reasons.add('Verify long shares held against a short in another account');continue;
    }
    const ira=accountType==='retirement';
    const event={fill:f,time:f.time,day,order,price:-f.cents/f.qty};
    if(!groups.has(s))groups.set(s,[]);
    if(closing) {
      const detail={openings:[],pending:[]};
      fillMatches.set(f,detail);
      let remaining=closing,pnl=0;
      for(const lot of s.lots){
        if(!remaining)break;
        if(lot.account!==f.account || lot.short!==shortClose)continue;
        const units=Math.min(remaining,lot.qty);
        const gain=(event.price-lot.entry.price)*(shortClose?-1:1);
        groups.get(s).push({...lot,qty:units,exit:event,gain});
        detail.openings.push({time:lot.entry.time,qty:units,price:lot.entry.fill.price,short:lot.short});
        pnl+=units*gain;remaining-=units;lot.qty-=units;
      }
      s.lots=s.lots.filter(l=>l.qty);
      closingQty.set(f,closing);salePnL.set(f,pnl);
      taxResults.set(f,{adjustment:0,disallowed:0});
    }
    if(opening)s.lots.push({account:f.account,ira,short:f.qty<0,qty:opening,entry:event});
  }
  const day=dayNumber(tradeDate(asOf));
  for(const [state,closed] of groups){
    calculateBasis(state,closed.concat(state.lots),day,taxResults,fillMatches);
  }
  const hasTaxableFills=fills.some(f=>f.time<=asOf && history.accounts[f.account]==='taxable');
  return {symbols,first,last,count:fills.length,accounts:Object.keys(history.accounts).length,hasTaxableFills,fills,salePnL,closingQty,taxResults,fillMatches,asOf};
}
export function exposure(state, quantity, short=false) {
  let remaining = quantity, cents = 0;
  const matches = [];
  for (const loss of state?.losses ?? []) {
    if (!!loss.short!==short) continue;
    if (!remaining) break;
    const qty = Math.min(remaining,loss.qty);
    cents += qty*loss.perShare;
    matches.push({qty,date:new Date(loss.day*86400000).toISOString().slice(0,10),until:afterWindow(loss.day)});
    remaining -= qty;
  }
  // Preserve fractional cents from split lots until the displayed total is rounded.
  const whole=Math.round(cents);
  return {cents:Math.abs(cents-whole)<1e-8?whole:cents, matched:quantity-remaining, matches};
}

export const defaults = {min:0.40,max:5,volumeMin:0,volumeMax:3000000,avgVolumeEnabled:false,avgVolumeMin:0,avgVolumeMax:3000000,priceMin:0,priceMax:1000,exclude:'',universe:'new',riskLimit:0};
export function criteria(input) {
  const f = {};
  for(const [name,low,high] of [['spread','min','max'],['volume','volumeMin','volumeMax'],['average daily volume','avgVolumeMin','avgVolumeMax'],['price','priceMin','priceMax']]){
    for(const key of [low,high]){
      const raw=input?.[key]===undefined && name!=='spread'?defaults[key]:input?.[key];
      if(typeof raw!=='number' && (typeof raw!=='string' || !raw.trim()))throw Error('Enter both '+name+' limits.');
      const value=Number(raw);
      if(!Number.isFinite(value) || value<0 || value>1e9)throw Error('Enter a valid nonnegative '+name+' limit.');
      if(name==='volume' && (!Number.isInteger(value) || value>defaults.volumeMax))throw Error('Volume must be a whole number from 0 to 3,000,000.');
      if(name==='average daily volume' && !Number.isInteger(value))throw Error('Average daily volume limits must be whole shares.');
      f[key]=value;
    }
    if(f[low]>f[high])throw Error('Minimum '+name+' exceeds maximum '+name+'.');
  }
  f.avgVolumeEnabled=input.avgVolumeEnabled??false;
  if(typeof f.avgVolumeEnabled!=='boolean')throw Error('Choose whether to filter average daily volume.');
  const excluded = String(input.exclude || '').split(/[\s,]+/).filter(Boolean).map(canonical);
  if (excluded.some(s => !/^[A-Z0-9.]{1,24}$/.test(s))) throw Error('Enter ticker symbols separated by spaces or commas.');
  f.exclude = [...new Set(excluded)].join(', ');
  f.universe=input.universe??defaults.universe;
  if(!['new','noLoss','risk','roth'].includes(f.universe))throw Error('Choose a supported symbol group.');
  const limit=input.riskLimit??0;
  if(!['string','number'].includes(typeof limit) || !/^\d+(?:\.\d{1,2})?$/.test(String(limit)) || Number(limit)>1e9)
    throw Error('Enter a nonnegative dollar limit with up to two decimal places.');
  f.riskLimit=Number(limit);
  return f;
}

// Both views use the ledger's unmatched long and short losses, including
// the latest possible expiration across modeled broker order sequences.
function windowDates(state){
  const view=state?.outcome?.views.all;
  let buy=view?.lastLongDay,sell=view?.lastShortDay;
  if(!view && !state?.reasons.size){
    for(const loss of state?.losses??[]){
      if(loss.short)sell=Math.max(sell??-Infinity,loss.day);
      else buy=Math.max(buy??-Infinity,loss.day);
    }
  }
  return {buyClearDate:buy==null?null:afterWindow(buy),sellClearDate:sell==null?null:afterWindow(sell)};
}

export function washWindow(ledger,symbol){
  const state=ledger.symbols.get(symbol),view=state?.outcome?.views.all;
  const base={symbol,fills:state?.fillCount??0};
  if(!ledger.hasTaxableFills)return {...base,status:'review',reason:'Import taxable trades to check wash-sale windows.'};
  if(state?.reasons.size && !view)return {...base,status:'review',reason:[...state.reasons].join(' · ')};
  const {buyClearDate,sellClearDate}=windowDates(state);
  const clearDate=[buyClearDate,sellClearDate].filter(Boolean).sort().at(-1);
  const riskCents=view?.risk.max??(state?.losses??[]).reduce((sum,l)=>sum+l.qty*l.perShare,0);
  const result={...base,status:clearDate?'active':'clear',buyClearDate,sellClearDate,clearDate,
    riskCents,minRiskCents:view?.risk.min??riskCents,modeled:!!view};
  const root=symbol.split('.')[0];
  for(const [other,related] of ledger.symbols){
    if(other===symbol || other.split('.')[0]!==root)continue;
    const dates=windowDates(related);
    if(dates.buyClearDate || dates.sellClearDate || (related.reasons.size && !related.outcome)){
      result.reason='Check related share class '+other+' in your records.';
      if(!clearDate)result.status='review';
      break;
    }
  }
  return result;
}

export function withinQuoteRanges(quote,f){
  return [quote.spread,quote.price,quote.volume].every(Number.isFinite) &&
    quote.spread>=f.min && quote.spread<=f.max && quote.volume>=f.volumeMin && quote.volume<=f.volumeMax &&
    quote.price>=f.priceMin && quote.price<=f.priceMax;
}
export function watchlist(quotes, ledger, f) {
  const exclude = new Set(f.exclude.split(', '));
  const rows = [], withheld = [];
  const rootCounts=new Map();
  for(const symbol of ledger.symbols.keys()){
    const root=symbol.split('.')[0];
    rootCounts.set(root,(rootCounts.get(root)||0)+1);
  }
  for (const quote of quotes) {
    if(!withinQuoteRanges(quote,f))continue;
    if(f.avgVolumeEnabled && !(Number.isFinite(quote.avgVolume) && quote.avgVolume>=f.avgVolumeMin && quote.avgVolume<=f.avgVolumeMax))continue;
    const symbol = canonical(quote.symbol);
    const state = ledger.symbols.get(symbol);
    const outcome=state?.outcome, view=outcome?.views.all;
    let reason = [...(state?.reasons ?? [])].join(' · ');
    let riskCents=0;
    const {buyClearDate,sellClearDate}=f.universe==='roth'?windowDates(state):{};
    if(view && ['roth','risk','noLoss'].includes(f.universe)){
      // Only release a reviewed symbol when every modeled outcome supports
      // the requested scanner mode. Preserve the ordinary new-symbol rule.
      if(outcome.openPosition)reason='Position may still be open';
      else if(view.pending.max>0)reason='IRA match needs review';
      else if(f.universe==='noLoss')reason=outcome.priorLoss?'Prior loss on a taxable lot':'';
      else if(f.universe==='risk'){
        riskCents=view.risk.max;
        reason=riskCents>Math.round(f.riskLimit*100)+1e-8?'Current loss at risk exceeds limit':'';
      }else reason='';
    }
    if(state?.fillCount && !view){
      if(!f.universe || f.universe==='new')reason ||= 'Previously traded';
      else if(state.matches.some(m=>m.treatment==='IRA sale · review'))reason ||= 'IRA match needs review';
      else if(state.lots.length)reason ||= 'Position still open';
      else if(f.universe==='noLoss' && state.hadTaxableLoss)reason ||= 'Prior loss on a taxable lot';
      else if(f.universe==='risk'){
        riskCents=state.losses.reduce((sum,l)=>sum+l.qty*l.perShare,0);
        if(riskCents>Math.round(f.riskLimit*100)+1e-8)reason ||= 'Current loss at risk exceeds limit';
      }
    }
    if(rootCounts.get(symbol.split('.')[0])>(state?1:0))reason ||= 'Related symbol in imported records';
    if(f.universe==='roth' && !ledger.hasTaxableFills)reason ||= 'No taxable trades imported';
    if (exclude.has(symbol)) reason = 'Skipped manually';
    if(buyClearDate || sellClearDate){
      const legs=buyClearDate && sellClearDate?'buy and sell':buyClearDate?'buy':'sell';
      const windowReason='Roth '+legs+' could match a taxable loss';
      const roundTripClearDate=[buyClearDate,sellClearDate].filter(Boolean).sort().at(-1);
      withheld.push({symbol,reason:reason?reason+' · '+windowReason:windowReason,buyClearDate,sellClearDate,roundTripClearDate});
      continue;
    }
    if(reason){withheld.push({symbol,reason});continue;}
    rows.push(f.universe==='risk'?{...quote,riskCents}:quote);
  }
  rows.sort((a,b) => b.spread-a.spread || a.symbol.localeCompare(b.symbol));
  withheld.sort((a,b) => a.symbol.localeCompare(b.symbol));
  return {rows,withheld};
}
