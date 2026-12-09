import {alignExecutionPair,tradeDate} from './statement.mjs';

const keyOf=(symbol,time)=>symbol+'|'+time;
const cashKey=f=>keyOf(f.symbol,f.time)+'|'+f.order;

// Use the merged execution sequence so saved fills supply inventory and overlaps appear once.
function pairShares(fills,selected){
  const first=fills.findIndex(selected);
  const last=fills.findLastIndex(selected);
  if(first<0)return null;
  const result={symbol:fills[first].symbol,opened:0,closed:0,paired:0,exceptions:[],autoPairs:[]};
  let long=0,short=0,uncertain=false;
  for(let i=0;i<=last;i++){
    const f=fills[i],included=selected(f),qty=Math.abs(f.qty),buy=f.qty>0;
    if(f.autoPaired && f.opening && (included || selected(fills[i+1]))){
      const close=fills[i+1];
      result.autoPairs.push({time:f.time,openQty:f.qty,openPrice:f.price,closeQty:close.qty,closePrice:close.price});
    }
    if(i===first)Object.assign(result,{startLong:long,startShort:short});
    const available=Math.max(0,buy?short:long);
    const close=f.opening==null?Math.min(available,qty):f.opening?0:qty;
    const open=qty-close;
    if(included){result.opened+=open;result.closed+=close;result.paired+=Math.min(available,close);}
    if((f.cashOnly && !f.flatEvidence) || f.splitTimingReview)uncertain=true;
    if(close>available){
      uncertain=true;
      if(i>=first){
        let from=i,to=i;
        while(from>0 && fills[from-1].time===f.time)from--;
        while(to+1<fills.length && fills[to+1].time===f.time)to++;
        const group=fills.slice(from,to+1);
        const laterShares=fills.slice(i+1,to+1).filter(row=>row.opening && Math.sign(row.qty)!==Math.sign(f.qty))
          .reduce((n,row)=>n+Math.abs(row.qty),0);
        result.exceptions.push({time:f.time,available,missing:close-available,
          reason:laterShares>=close-available?'Same-second execution order':'Closing quantity exceeds recorded inventory',
          rows:group.map(row=>({time:row.time,qty:row.qty,price:row.price,opening:row.opening,closingRow:row===f}))});
      }
    }
    // Signed balances preserve the actual ending position even after a sequence exception.
    if(buy){short-=close;long+=open;}else{long-=close;short+=open;}
  }
  return {...result,endLong:long,endShort:short,uncertain};
}

export function importAudit(before,after,statement,ledger){
  const {account}=statement;
  const included=new Set(statement.fills.map(f=>keyOf(f.symbol,f.time))),includedParts=new Set();
  const fileBatches=Map.groupBy(statement.fills,f=>keyOf(f.symbol,f.time));
  const fileIds=new Set([...Object.keys(statement.cashDetails),...Object.keys(statement.unmatchedDetails)]);
  const cashOnly=new Set(),symbols=new Set(),dates=new Map();
  let updated=0;
  function dayFor(f){
    const date=tradeDate(f.time),key=f.symbol+'|'+date;
    if(!dates.has(key))dates.set(key,{symbol:f.symbol,date,confirmed:0,pending:0,unmatched:0,unmatchedNet:0,
      gross:0,net:0,fees:0,missingBreakdown:0,pendingGross:0,variance:0,rounding:0,differences:[],unmatchedRows:[]});
    return dates.get(key);
  }
  function addCash(f,parts,expected){
    const row=dayFor(f);
    if(f.cents==null){row.pending++;row.pendingGross+=expected;return;}
    row.confirmed++;row.net+=f.cents;
    if(!parts.length || parts.some(r=>r?.postedGrossCents==null)){row.missingBreakdown++;return;}
    const gross=parts.reduce((n,r)=>n+r.postedGrossCents,0);
    row.gross+=gross;row.fees+=f.cents-gross;
    const diff=gross-expected;
    if(!diff)return;
    // Two exports can round the same half-cent trade to adjacent pennies.
    // Check the actual quantity and price against both amounts.
    const midpoint=(gross+expected)/2, unrounded=-f.qty*f.price*100;
    if(parts.length===1 && Math.abs(diff)===1 && Math.abs(unrounded-midpoint)<1e-7){
      row.rounding++;return;
    }
    row.variance+=Math.abs(diff);row.differences.push({time:f.time,qty:f.qty,expected,gross,diff});
  }
  for(const [key,batch] of Object.entries(after.batches)){
    if(batch[0]?.account!==account)continue;
    const first=batch[0],k=keyOf(first.symbol,first.time),fromFile=alignExecutionPair(batch,fileBatches.get(k));
    const prior=alignExecutionPair(batch,before.batches[key]);
    for(const [i,f] of batch.entries()){
      const ids=f.cashIds??[],previous=prior?.[i];
      const upgraded=previous?.cents===null && f.cents!=null;
      if(!fromFile && !upgraded && !ids.some(id=>fileIds.has(id)))continue;
      if(upgraded)updated++;
      if(!fromFile){
        if(ids.length && ids.every(id=>after.cashDetails?.[id])){
          for(const id of ids)includedParts.add(cashKey(after.cashDetails[id]));
        }else included.add(k);
      }
      symbols.add(f.symbol);
      const gross=fromFile?.[i]?.grossCents??f.grossCents??-Math.sign(f.qty)*Math.round(Math.abs(f.qty)*f.price*100);
      addCash(f,ids.map(id=>after.cashDetails?.[id]),gross);
    }
  }
  for(const [id,f] of Object.entries(statement.cashDetails)){
    if(!f.cashOnly || after.pendingCash?.[id])continue;
    // A previously reconciled posting can also appear in a cash-only reimport.
    cashOnly.add(cashKey(f));symbols.add(f.symbol);
  }
  for(const r of statement.unmatchedPostings??[]){
    if(!after.pendingCash?.[r.id])continue;
    const row=dayFor(r);row.unmatched++;row.unmatchedNet+=r.cents;
    row.unmatchedRows.push({time:r.time,qty:r.qty,price:r.price,gross:r.postedGrossCents,net:r.cents});
  }
  const matching=ledger.fills.filter(f=>f.account===account && symbols.has(f.symbol));
  const selected=f=>f.cashOnly?cashOnly.has(cashKey(f)):included.has(keyOf(f.symbol,f.executionTime??f.time)) ||
    includedParts.has(keyOf(f.symbol,f.postingTime)+'|'+f.order);
  const pairs=[];
  for(const group of Map.groupBy(matching,f=>f.symbol).values()){
    for(const f of group)if(f.cashOnly && selected(f))addCash(f,[f],-Math.sign(f.qty)*Math.round(Math.abs(f.qty)*f.price*100));
    const row=pairShares(group,selected);if(row)pairs.push(row);
  }
  pairs.sort((a,b)=>b.exceptions.length-a.exceptions.length || a.symbol.localeCompare(b.symbol));
  const cash=[...dates.values()].sort((a,b)=>a.date.localeCompare(b.date)||a.symbol.localeCompare(b.symbol));
  return {pairs,cash,updated};
}
