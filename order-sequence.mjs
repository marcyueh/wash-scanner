import { shiftDate, tradeDate } from './statement.mjs';
import { collectOutcome } from './outcome.mjs';
import { createHash } from 'node:crypto';

const start = f => f.brokerOpened ?? f.time;
const touches = (a,b) => a.time > start(b) || a.time === b.time;
const maxSequences = 512;
const maxFillVisits = 512000;
const largeOutcomes=new Map();

// In completion-time order, all records covered by a later working order form
// a contiguous interval. TOS retains its source sequence within one account.
function components(fills) {
  const groups=[];
  for(let end=fills.length;end>0;){
    let first=end-1,from=start(fills[first]);
    while(first && (fills[first-1].time>from || fills[first-1].time===fills[first].time)){
      from=Math.min(from,start(fills[--first]));
    }
    groups.push(fills.slice(first,end));end=first;
  }
  return groups.reverse();
}

function isolatedPair(group,position,broker){
  if(group.length!==2 || position || !group.every(f=>f.account===broker && Number.isFinite(f.brokerOpened)))return;
  const open=group.find(f=>f.opening===true),close=group.find(f=>f.opening===false);
  if(open && close && open.qty===-close.qty && open.time<=close.time)return [open,close];
}

function alternatives(group,broker,limit){
  if(group.length>32)return null;
  const before=group.map((b,j)=>group.filter((a,i)=>a!==b && (
    a.time<=start(b) && a.time!==b.time ||
    a.account===b.account && a.account!==broker && i<j)));
  const results=[],used=new Set(),order=[];
  function visit(){
    if(order.length===group.length){results.push([...order]);return;}
    for(const [i,f] of group.entries()){
      if(used.has(f) || !before[i].every(a=>used.has(a)))continue;
      used.add(f);order.push(f);visit();order.pop();used.delete(f);
      if(results.length>limit)return;
    }
  }
  visit();
  return results.length && results.length<=limit?results:null;
}

// Compare named fills, including lots and replacement links. Equal grand
// totals alone can conceal a different tax result on an individual sale.
function fingerprint(ledger,symbol){
  const s=ledger.symbols.get(symbol);
  const key=row=>JSON.stringify(row,(_,v)=>typeof v==='number' && !Number.isInteger(v)?Math.round(v*1e7)/1e7:v);
  const sorted=rows=>rows.map(key).sort();
  return JSON.stringify([
    sorted([...ledger.taxResults].map(([f,t])=>[f.time,ledger.salePnL.get(f),t,
      sorted(ledger.fillMatches.get(f).openings)])),
    sorted(s.matches),sorted([...Map.groupBy(s.lots,l=>l.account).entries()]),
    sorted([...Map.groupBy(s.losses,l=>!!l.short).entries()]),s.hadTaxableLoss
  ]);
}

// A multi-share overnight average can hide separate fills at different prices on each day.
export function overnightOutcome(fills,broker,replay,history,issues){
  if(issues.length!==1 || !issues[0].reason.includes('execution date needs confirmation'))return;
  const uncertain=fills.filter(f=>f.account===broker && Number.isFinite(f.brokerOpened) && tradeDate(start(f))!==tradeDate(f.time));
  if(uncertain.length!==1)return;
  const [order]=uncertain;
  if((Math.abs(order.qty)!==1 && !order.assumedWholeOrder) || shiftDate(tradeDate(start(order)),1)!==tradeDate(order.time) ||
      fills.some(f=>f.account===broker && (!Number.isFinite(f.brokerOpened) || start(f)>f.time)) ||
      fills.some((f,i)=>i && touches(fills[i-1],f) && (f.account===broker || f.account!==fills[i-1].account)))return;
  const outcome={count:0,views:{}};
  for(const time of [start(order),order.time]){
    const state=replay(fills.map(f=>f===order?{...f,time,brokerOpened:time}:f)).symbols.get(order.symbol);
    if(state.reasons.size)return {additionalReasons:[...state.reasons],windows:[]};
    collectOutcome(outcome,state,history);
  }
  return {outcome,windows:[]};
}

export function resolveOrderSequence(fills,broker,replay,sourceBlocked,history,asOf){
  const conflict=fills.some((f,i)=>i && touches(fills[i-1],f) &&
    (f.brokerOpened!=null || fills[i-1].account!==f.account));
  if(!conflict)return;
  const windows=[],choices=[],ordered=[];
  let position=0,count=1;
  for(const group of components(fills)){
    const first=group[0];
    const uncertain=group.length>1 && (group.some(f=>f.brokerOpened!=null) ||
      group.some(f=>f.account!==first.account));
    let order=group;
    if(uncertain){
      const from=group.reduce((t,f)=>Math.min(t,start(f)),start(first)),through=group.at(-1).time;
      const accounts=[...new Set(group.map(f=>f.account))];
      const window={from,through,accounts,kind:accounts.length>1?'cross':'sequence'};
      if(tradeDate(from)!==tradeDate(through)){if(accounts.length>1 || !sourceBlocked)windows.push(window);count=Infinity;}
      const pair=isolatedPair(group,position,broker);
      if(pair)order=pair;
      else if(tradeDate(from)===tradeDate(through)){
        windows.push(window);
        const options=!sourceBlocked && count<=maxSequences?alternatives(group,broker,Math.floor(maxSequences/count)):null;
        if(!options)count=Infinity;
        else {choices.push({offset:ordered.length,options});count*=options.length;}
      }
    }
    for(const f of order){ordered.push(f);if(f.account===broker)position+=f.qty;}
  }
  if(sourceBlocked || count>maxSequences)return {windows};
  if(!choices.length && !windows.length)return {ordered,windows:[]};
  const visits=count*fills.length;
  if(visits>maxFillVisits)return {windows};
  // Reuse expensive aggregate proofs across refreshes and unrelated imports.
  // Account scope, ordered fill evidence and the risk date all affect the result.
  let cacheKey;
  if(visits>200000 && Number.isFinite(asOf)){
    cacheKey=createHash('sha256').update(JSON.stringify([broker,history.accounts,history.registrations,tradeDate(asOf),fills])).digest('hex');
    const saved=largeOutcomes.get(cacheKey);
    if(saved)return {outcome:saved,windows};
  }

  // Give each fill a distinct identity on its real trading day for comparison
  // only. The production ledger always keeps the reported timestamps.
  const tagged=new Map(fills.map((f,i)=>[f,{...f,time:Date.parse(tradeDate(f.time)+'T12:00:00Z')+i}]));
  const outcome={count:0,views:{}};
  const realTimes=new Map([...tagged].map(([f,tag])=>[tag.time,f.time]));
  let expected, same=true, iraKey;
  for(let n=0;n<count;n++){
    let variant=n;
    const seq=ordered.slice();
    for(const {offset,options} of choices){
      const choice=options[variant%options.length];
      variant=Math.floor(variant/options.length);
      seq.splice(offset,choice.length,...choice);
    }
    const ledger=replay(seq.map(f=>tagged.get(f)));
    const state=ledger.symbols.get(fills[0].symbol);
    if(state.reasons.size){
      const original=state.conflictFill && fills.find(f=>tagged.get(f)===state.conflictFill);
      return {windows,positionConflict:original};
    }
    if(same){
      const result=fingerprint(ledger,fills[0].symbol);
      if(n && result!==expected)same=false;
      expected=result;
    }
    collectOutcome(outcome,state,history);
    if(!n || outcome.iraMatches){
      const rows=state.matches.filter(m=>m.treatment==='permanent' || m.treatment==='IRA sale · review');
      const key=JSON.stringify(rows.map(m=>JSON.stringify(m)).sort());
      if(!n){
        iraKey=key;
        outcome.iraMatches=rows.map(m=>({...m,sale:realTimes.get(m.sale),replacement:realTimes.get(m.replacement)}));
      }else if(key!==iraKey)delete outcome.iraMatches;
    }
  }
  if(!same && cacheKey){
    if(largeOutcomes.size>=16)largeOutcomes.delete(largeOutcomes.keys().next().value);
    largeOutcomes.set(cacheKey,outcome);
  }
  return same?{ordered,windows:[]}:{outcome,windows};
}
