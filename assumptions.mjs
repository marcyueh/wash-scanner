// Match the original fill including its economics and reported position effect.
// A corrected import or an ambiguous match requires another review.
export function assumptionSource(f) {
  return {account:f.account,symbol:f.symbol,time:f.time,qty:f.qty,price:f.price,cents:f.cents,
    opening:f.opening??null,cashOnly:!!f.cashOnly,brokerOpened:f.brokerOpened??null,referenceSlot:f.referenceSlot??null};
}

export function applyAssumptions(history,fills) {
  const notes=history.assumptions??[], reviews=[];
  if(!notes.length)return {history,fills,reviews};
  const changes=new Map(), issues=[...history.issues], bySymbol=Map.groupBy(fills,f=>f.symbol);
  for(const note of notes){
    const rows=bySymbol.get(note.symbol)??[], matched=[];
    for(const entry of note.entries){
      const found=rows.filter(f=>Object.entries(assumptionSource(f)).every(([k,v])=>entry.source[k]===v));
      if(found.length!==1 || history.accounts[entry.source.account]!==entry.accountType)break;
      const f=found[0];
      if(entry.orderKey && (history.batches[entry.orderKey]?.length!==1 || history.batches[entry.orderKey][0]!==f))break;
      matched.push(f);
    }
    const active=matched.length===note.entries.length && matched.length>0;
    reviews.push({symbol:note.symbol,description:note.description,active,entries:note.entries.map(e=>e.source)});
    if(!active){
      issues.push({symbol:note.symbol,account:note.entries[0]?.source.account,reason:'Saved assumption needs review after a source record changed'});
      continue;
    }
    for(const [i,entry] of note.entries.entries()){
      const f=matched[i];
      switch(entry.use){
        case 'order-start':
        case 'order-end': {
          const time=entry.use==='order-start'?f.brokerOpened:f.time;
          changes.set(f,{...f,time,brokerOpened:time});
          const ix=issues.findIndex(x=>x.brokerOrder===entry.orderKey && x.account===f.account && x.symbol===f.symbol &&
            x.reason.startsWith('TradeStation execution date needs confirmation'));
          if(ix>=0)issues.splice(ix,1);
          break;
        }
        case 'whole-order-range': changes.set(f,{...f,assumedWholeOrder:true});break;
        case 'separate-long': changes.set(f,{...f,assumedLongFor:note.symbol});break;
        case 'separate-short': changes.set(f,{...f,cashOnly:false,opening:true,assumedShortFor:note.symbol});break;
        case 'close': changes.set(f,{...f,cashOnly:false,opening:false});break;
      }
      if(changes.has(f))changes.get(f).assumedUse=entry.use;
    }
  }
  // Preserve the imported order within a timestamp. Date overrides can move an
  // order across other fills, so restore chronological order before FIFO replay.
  const adjusted=fills.map(f=>changes.get(f)??f).sort((a,b)=>a.time-b.time ||
    a.account.localeCompare(b.account) || a.symbol.localeCompare(b.symbol));
  return {history:{...history,issues},fills:adjusted,reviews};
}
