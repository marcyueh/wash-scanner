import {tradeDate} from './statement.mjs';

// Source rows and timestamps stay intact. Only the ledger replay is reordered.
export function pairDailyTies(fills,history,asOf){
  const candidates=new Set();
  for(const f of fills)if(f.dailyActivity && f.opening===false)candidates.add(f.symbol);
  for(const issue of history.issues)candidates.delete(issue.symbol);
  for(const symbol of Object.values(history.pendingCash??{}))candidates.delete(symbol);
  if(!candidates.size)return fills;
  const swaps=new Map();
  for(const rows of Map.groupBy(fills.filter(f=>candidates.has(f.symbol)),f=>f.symbol).values()){
    const possible=new Set();
    for(const tied of Map.groupBy(rows,f=>f.time).values()){
      if(tied.length!==2)continue;
      const [close,open]=tied;
      if(close.account===open.account && close.account!==history.tradestation?.account &&
          tied.every(f=>f.dailyActivity && !f.cashOnly && !f.splitTimingReview &&
            (f.executionTime==null || f.executionTime===f.time)) &&
          close.opening===false && open.opening===true && close.qty*open.qty<0 && Math.abs(close.qty)<=Math.abs(open.qty))
        possible.add(close);
    }
    if(!possible.size)continue;
    for(const accountRows of Map.groupBy(rows,f=>f.account).values()){
      let position=0,reliable=true;
      for(const day of Map.groupBy(accountRows,f=>tradeDate(f.time)).values()){
        if(!reliable || day.at(-1).time>asOf)break;
        const pairs=[];
        for(let i=0;i<day.length;i++){
          const f=day[i];
          if(position===0 && possible.has(f)){
            const open=day[++i];
            pairs.push([f,open]);position=open.qty+f.qty;continue;
          }
          const opposite=position*f.qty<0;
          const validClose=f.opening===false && opposite && Math.abs(f.qty)<=Math.abs(position);
          const validOpen=f.opening===true && !opposite;
          const known=f.cashOnly?f.flatEvidence:validOpen || validClose;
          if(!known || f.splitTimingReview){reliable=false;break;}
          position+=f.qty;
        }
        if(!pairs.length)continue;
        if(!reliable || position!==0){reliable=false;break;}
        for(const [close,open] of pairs){
          swaps.set(close,{...open,autoPaired:true});
          swaps.set(open,{...close,autoPaired:true});
        }
      }
    }
  }
  return swaps.size?fills.map(f=>swaps.get(f)??f):fills;
}
