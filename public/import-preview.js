import {el,money,price,stamp,table} from './ui.js';

function disclosure(label,build){
  const box=el('details'),body=el('div');
  box.append(el('summary',label),body);
  box.ontoggle=()=>{if(box.open && !body.hasChildNodes())build(body);};
  return box;
}
function grid(parent,columns,rows){
  const wrap=el('div',null,'table-wrap');parent.append(wrap);
  table(wrap,columns,rows,'No matching records.');
}
function side(f){
  if(f.opening==null)return f.qty>0?'Buy':'Sell';
  if(f.qty>0)return f.opening?'Buy':'Cover';
  return f.opening?'Sell short':'Sell';
}
function position(long,short){
  const balances=[];
  for(const [qty,label] of [[long,'long'],[short,'short']]){
    if(qty)balances.push(Math.abs(qty)+' '+label+(qty<0?' deficit':''));
  }
  return balances.join(' / ') || 'Flat';
}

export function showConflicts(out,r){
  out.replaceChildren(el('h3','Import blocked'),el('p',r.account+' · '+r.conflicts.length+' blocking conflict'+(r.conflicts.length===1?'':'s')+'. Resolve the overlapping records before saving.'));
  for(const c of r.conflicts)out.append(disclosure(c.symbol+' · '+stamp(c.time)+' ET',body=>{
    body.append(el('p',c.message));
    grid(body,['Record','Time (ET)','Side','Shares','Price','Net cash'],
      [['Saved',c.saved],['CSV',c.uploaded]].flatMap(([label,rows])=>rows.map(f=>[label,stamp(f.time),side(f),Math.abs(f.qty),price(f.price),money(f.cents)])));
  }));
}

export function showAudit(out,r){
  const {pairs,cash}=r.audit;
  const sum=(rows,key)=>rows.reduce((n,row)=>n+row[key],0);
  const flagged=pairs.filter(row=>row.exceptions.length);
  out.append(el('h3','Share pairing'),el('p',r.account+' · '+sum(pairs,'paired').toLocaleString()+' of '+sum(pairs,'closed').toLocaleString()+' closing shares paired.','hint'));
  for(const row of pairs.filter(p=>p.autoPairs?.length))out.append(disclosure(row.symbol+' · Auto-paired',body=>{
    body.append(el('p','The position was flat before these fills. Only the opening-first sequence covers the closing shares, and the recorded day ends flat.'));
    grid(body,['Time (ET)','Opening fill','Opening price','Closing fill','Closing price'],row.autoPairs.map(p=>[
      stamp(p.time),(p.openQty>0?'Buy ':'Sell short ')+Math.abs(p.openQty),price(p.openPrice),
      (p.closeQty>0?'Cover ':'Sell ')+Math.abs(p.closeQty),price(p.closePrice)]));
  }));
  for(const row of flagged)out.append(disclosure(row.symbol+' · '+row.exceptions.length+' pairing exception'+(row.exceptions.length===1?'':'s'),body=>{
    for(const e of row.exceptions){
      body.append(el('p',e.reason+' · '+stamp(e.time)+' ET. '+e.available+' shares available before the close, '+e.missing+' additional shares needed.'));
      grid(body,['Time (ET)','Side','Shares','Fill price'],e.rows.map(f=>[stamp(f.time),side(f)+(f.closingRow?' · flagged':''),Math.abs(f.qty),price(f.price)]));
    }
  }));
  if(pairs.length)out.append(disclosure('Positions by symbol ('+pairs.length+')',body=>{
    body.append(el('p','Start and end include saved fills in this account. Opened, closed and paired cover the executions in this import.','hint'));
    grid(body,['Symbol','Start','Opened','Closed','Paired','End','Check'],pairs.map(p=>[p.symbol,
      position(p.startLong,p.startShort),p.opened,p.closed,p.paired,position(p.endLong,p.endShort),
      p.exceptions.length?'Review close':p.uncertain?'Verify inventory':p.endLong || p.endShort?'Open position':'Balanced']));
  }));
  out.append(el('h3','Cash and fees'),el('p',sum(cash,'confirmed')+' confirmed · '+sum(cash,'pending')+' awaiting cash · '+sum(cash,'unmatched')+' unmatched postings','hint'));
  const rounding=cash.reduce((n,r)=>n+(r.rounding??0),0);
  if(rounding)out.append(el('p',rounding+' half-cent rounding differences verified from shares and fill price. The ledger uses the posted cash amounts.','hint'));
  const discrepancies=cash.filter(c=>c.differences.length || c.unmatched);
  if(discrepancies.length)out.append(disclosure('Cash exceptions ('+discrepancies.length+' symbol / date groups)',list=>{
    for(const row of discrepancies)list.append(disclosure(row.symbol+' · '+row.date,body=>{
      if(row.differences.length)grid(body,['Time (ET)','Shares','Execution gross','Posted gross','Difference'],row.differences.map(f=>[stamp(f.time),Math.abs(f.qty),money(f.expected),money(f.gross),money(f.diff)]));
      if(row.unmatched)grid(body,['Unmatched posting (ET)','Signed shares','Price','Posted gross','Net cash'],row.unmatchedRows.map(f=>[stamp(f.time),f.qty,price(f.price),money(f.gross),money(f.net)]));
    }));
  }));
  if(cash.length)out.append(disclosure('Cash by symbol and trade date ('+cash.length+')',body=>{
    body.append(el('p','Posted gross, signed fees and net cash cover confirmed records. A dash indicates unavailable detail. The difference column sums unexplained differences per execution.','hint'));
    grid(body,['Date (ET)','Symbol','Confirmed','Posted gross','Fees / credits','Net cash','Pending fills','Pending gross','Unmatched postings','Unmatched net','Rounding items','Unexplained difference'],
      cash.map(c=>[c.date,c.symbol,c.confirmed,money(c.confirmed && !c.missingBreakdown?c.gross:null),
        money(c.confirmed && !c.missingBreakdown?c.fees:null),money(c.confirmed?c.net:null),c.pending,money(c.pending?c.pendingGross:null),
        c.unmatched,money(c.unmatched?c.unmatchedNet:null),c.rounding??0,money(c.confirmed && !c.missingBreakdown?c.variance:null)]));
  }));
}
