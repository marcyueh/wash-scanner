import { coverSettlement } from './settlement.mjs';

const epsilon=1e-8;
const isoDay=day=>new Date(day*86400000).toISOString().slice(0,10);
const lossPerShare=n=>Math.max(0,n.received-n.group.gain);

// Every link transfers basis between equal-sized share slices. Split the connected
// slices together so a change affecting 3 shares never reprices the other 97.
function split(node,qty) {
  if(node.qty===qty)return;
  const copies=new Map(),pending=[node];
  while(pending.length) {
    const n=pending.pop();
    if(copies.has(n))continue;
    copies.set(n,{...n,qty:n.qty-qty});
    for(const other of [n.fromOpen,n.fromClose,n.to])if(other)pending.push(other);
  }
  for(const [n,tail] of copies){
    n.qty=qty;n.next=tail;
    tail.fromOpen=copies.get(n.fromOpen);tail.fromClose=copies.get(n.fromClose);tail.to=copies.get(n.to);
  }
}

// Each bit identifies a closing fill in this symbol. Updating the two paths
// on a new link makes cycle checks independent of chain length during matching.
function connect(source,target,slot,key) {
  target[key]=source;source.to=target;source.toClose=slot.close;
  for(let n=target;n;n=n.to){
    const up=n.up|source.up;
    if(up===n.up)break;
    n.up=up;
  }
  const pending=[source];
  while(pending.length){
    const n=pending.pop();
    const down=n.down|target.down;
    if(down===n.down)continue;
    n.down=down;
    if(n.fromOpen)pending.push(n.fromOpen);
    if(n.fromClose)pending.push(n.fromClose);
  }
}

function lowerBound(slots,day) {
  let lo=0,hi=slots.length;
  while(lo<hi){const mid=Math.floor((lo+hi)/2);if(slots[mid].event.day<day)lo=mid+1;else hi=mid;}
  return lo;
}

function replacement(source,slots) {
  const g=source.group;
  function available(i){
    let j=i;while(j<slots.length && slots[j].skip!==undefined)j=slots[j].skip;
    while(i<j){const next=slots[i].skip;slots[i].skip=j;i=next;}
    return j;
  }
  for(let i=available(lowerBound(slots,g.anchor-30));i<slots.length;i=available(i+1)){
    const slot=slots[i],other=slot.group;
    if(slot.event.day>g.anchor+30)break;
    if(other.exit===g.exit)continue;
    // Look-back opening shares must still be held. A prior sale of owned
    // stock also qualifies for a short loss under section 1091(e)(1).
    if(!slot.close && other.exit && other.exit.order<=g.exit.order)continue;
    if(slot.close && !g.short && other.exit.order<g.exit.order)continue;
    const key=slot.close?'fromClose':'fromOpen';
    while(slot.first?.[key])slot.first=slot.first.next;
    if(!slot.first){slot.skip=available(i+1);continue;}
    if((source.up & other.bit)!==0n)continue;
    for(let n=slot.first;n;n=n.next){
      if(n[key])continue;
      if((source.up & n.down)===0n)return {node:n,slot,key};
    }
  }
}

function settle(node,slots,currentOrder) {
  // Only the increment travels down an established link. Its replacement
  // quantity stays reserved even when a later cover revises the dollar loss.
  const pending=[node];
  let newLinks=0;
  while(pending.length) {
    // A revised older sale can compete with its own downstream disposition
    // for available shares. Process the earlier disposal first.
    if(pending.length>1)pending.sort((a,b)=>(b.group.exit?.order??Infinity)-(a.group.exit?.order??Infinity));
    const n=pending.pop(),g=n.group;
    if(!g.exit || g.exit.order>currentOrder || g.ira || n.noReplacement)continue;
    const amount=lossPerShare(n),delta=amount-n.forwarded;
    if(delta<=epsilon)continue;
    if(!n.to){
      const found=replacement(n,slots[Number(g.short)]);
      if(!found){n.noReplacement=true;continue;}
      const k=Math.min(n.qty,found.node.qty);
      if(k<n.qty){split(n,k);pending.push(n.next);}
      split(found.node,k);
      connect(n,found.node,found.slot,found.key);
      newLinks++;
    }
    n.forwarded=amount;
    if(!n.to.group.ira){n.to.received+=delta;pending.push(n.to);}
  }
  return newLinks;
}

// Splitting an established chain can split a slice that was already queued
// for propagation. Price every final slice from its original execution again,
// in dependency order. Newly loss-making shares can claim unused replacements.
function priceLinks(groups) {
  const ready=[];
  for(const g of groups)for(let n=g.head;n;n=n.next){
    n.remainingInputs=Number(!!n.fromOpen)+Number(!!n.fromClose);
    n.received=0;n.forwarded=0;
    if(!n.remainingInputs)ready.push(n);
  }
  while(ready.length){
    const n=ready.pop();
    if(!n.to)continue;
    n.forwarded=lossPerShare(n);
    if(!n.to.group.ira)n.to.received+=n.forwarded;
    if(--n.to.remainingInputs===0)ready.push(n.to);
  }
}

// FIFO inventory provides the immutable opening and closing legs. Allocations
// are derived from scratch for each ledger snapshot, including overlapping imports.
export function calculateBasis(state,groups,asOfDay,taxResults,fillMatches) {
  const slots=[[],[]],closed=[],matches=new Map(),openLosses=new Map();
  const bits=new Map();
  const mixed=groups.some(g=>g.short) && groups.some(g=>!g.short);
  for(const g of groups){
    if(mixed && g.exit && !bits.has(g.exit))bits.set(g.exit,1n<<BigInt(bits.size));
    g.bit=bits.get(g.exit)||0n;
    g.head={group:g,qty:g.qty,received:0,forwarded:0,up:g.bit,down:g.bit};
    slots[Number(g.short)].push({event:g.entry,group:g,first:g.head,close:false});
    if(!g.exit)continue;
    g.anchor=g.short?coverSettlement(g.exit.day):g.exit.day;
    closed.push(g);
    slots[Number(!g.short)].push({event:g.exit,group:g,first:g.head,close:true});
  }
  // Groups are created at FIFO disposal; their order within the same entry
  // or exit is the original share order (including residual open shares).
  for(const side of slots)side.sort((a,b)=>a.event.order-b.event.order);
  for(const g of closed)for(let n=g.head;n;n=n.next)settle(n,slots,g.exit.order);
  let added;
  do {
    priceLinks(groups);
    added=0;
    for(const g of closed)for(let n=g.head;n;n=n.next)
      if(!n.to && !n.noReplacement && !g.ira && lossPerShare(n)>epsilon)added+=settle(n,slots,Infinity);
  } while(added);

  state.lots=[];
  for(const g of groups)for(let n=g.head;n;n=n.next){
    const qty=n.qty;
    if(!g.exit){
      state.lots.push({account:g.account,ira:g.ira,short:g.short,time:g.entry.time,day:g.entry.day,qty,
        adjustment:n.received,basis:g.entry.price+(g.short?-1:1)*n.received,matched:!!n.fromOpen});
      continue;
    }
    const tax=taxResults.get(g.exit.fill);
    if(!g.ira && lossPerShare(n)>epsilon)state.hadTaxableLoss=true;
    tax.adjustment+=qty*n.received;
    const pending=n.to?.group.ira && g.short;
    if(pending)tax.pending=(tax.pending||0)+qty*n.forwarded;
    else tax.disallowed+=qty*n.forwarded;
    if(!n.to){
      const loss=lossPerShare(n);
      if(!g.ira && loss>epsilon && asOfDay-g.anchor<=30){
        const key=[g.exit.order,g.anchor,loss,g.short].join('|');
        if(!openLosses.has(key))openLosses.set(key,{account:g.account,qty:0,perShare:loss,time:g.exit.time,day:g.anchor,short:g.short});
        openLosses.get(key).qty+=qty;
      }
      continue;
    }
    const dest=n.to.group,event=n.toClose?dest.exit:dest.entry,permanent=dest.ira&&!g.short;
    const treatment=permanent?'permanent':dest.ira?'IRA sale · review':n.toClose?'closed trade':'deferred';
    const key=[g.exit.order,event.order,treatment,n.toClose,g.short].join('|');
    if(!matches.has(key)){
      const row={sale:g.exit.time,saleAccount:g.account,replacement:event.time,replacementAccount:dest.account,qty:0,cents:0,treatment};
      if(g.short)Object.assign(row,{short:true,completion:isoDay(g.anchor)});
      if(n.toClose)row.replacementKind=dest.short?'cover':'stock sale';
      matches.set(key,row);
      if(pending)fillMatches.get(g.exit.fill).pending.push(row);
    }
    const row=matches.get(key),cents=qty*n.forwarded;
    row.qty+=qty;row.cents+=cents;
    if(permanent)state.permanentCents+=cents;
    if(n.toClose && event.order<g.exit.order && !dest.ira){
      // Show the incremental effect of repricing this closed sale after its
      // opening-lot adjustment. Its outgoing edge includes the final loss.
      const before=dest.gain-(n.to.fromOpen?.forwarded || 0);
      row.repricedShares=(row.repricedShares||0)+qty;
      row.beforeCents=(row.beforeCents||0)+qty*before;
      row.afterCents=(row.afterCents||0)+qty*before-cents;
      const additional=qty*(Math.max(0,n.forwarded-before)-Math.max(0,-before));
      row.additionalLoss=(row.additionalLoss||0)+additional;
      row.forwardedAdditional=(row.forwardedAdditional||0)+(n.to.to?additional:0);
    }
  }
  state.matches=[...matches.values()];
  state.losses=[...openLosses.values()];
}
