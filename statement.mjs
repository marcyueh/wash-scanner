import { createHash } from 'node:crypto';

// Statement sections have independent headers. Quoted descriptions may contain commas and newlines.
function csvRows(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i=0; i<text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i+1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && c === ',') { row.push(field); field = ''; }
    else if (!quoted && (c === '\n' || c === '\r')) {
      if (c === '\r' && text[i+1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (quoted) throw Error('An unfinished quoted field was found in the CSV.');
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function section(rows,title,required,optional=false) {
  const index = rows.findIndex(r => r[0]?.trim() === title && r.slice(1).every(v=>!v));
  if (index < 0 && optional) return [];
  const header = rows[index+1] || [];
  if (index < 0 || !required.every(k=>header.includes(k))) throw Error('Missing or unsupported '+title+' section.');
  const records = [];
  for (const row of rows.slice(index+2)) {
    if (row.every(v=>!v.trim())) break;
    records.push(Object.fromEntries(header.map((k,i)=>[k,(row[i] || '').trim()])));
  }
  return records;
}

function number(field) {
  const value = field.replace(/[$,]/g,'').replace(/^\((.*)\)$/,'-$1');
  if (!value || !Number.isFinite(Number(value))) throw Error('Invalid numeric value in the statement.');
  return Number(value);
}

const zones = ['America/New_York','America/Chicago','America/Denver','America/Los_Angeles'];
const offsets = new Map();
function timestamp(raw,zone) {
  const m = /^(\d\d?)\/(\d\d?)\/(\d{2}|\d{4}) (\d\d?):(\d\d):(\d\d)$/.exec(raw);
  if (!m) throw Error('Unsupported execution timestamp.');
  const [,mo,d,yr,h,min,s] = m;
  const day = (yr.length===2?'20':'')+yr+'-'+mo.padStart(2,'0')+'-'+d.padStart(2,'0');
  const calendar=Date.parse(day+'T00:00:00Z');
  if(!Number.isFinite(calendar) || new Date(calendar).toISOString().slice(0,10)!==day || +h>23 || +min>59 || +s>59)
    throw Error('Invalid execution timestamp.');
  const key = zone+'|'+day;
  if (!offsets.has(key)) offsets.set(key,new Intl.DateTimeFormat('en-US',{timeZone:zone,timeZoneName:'longOffset'})
    .formatToParts(new Date(day+'T18:00:00Z')).find(x=>x.type==='timeZoneName').value.slice(3));
  const offset = offsets.get(key);
  const ms = Date.parse(day+'T'+h.padStart(2,'0')+':'+min+':'+s+offset);
  if (!Number.isFinite(ms)) throw Error('Invalid execution timestamp.');
  return ms;
}

function fillKey(time,symbol,qty,price) { return [time,symbol,qty,price].join('|'); }
function digest(value) { return createHash('sha256').update(value).digest('hex'); }

const marketDay = new Intl.DateTimeFormat('en-CA', {timeZone:'America/New_York', year:'numeric', month:'2-digit', day:'2-digit'});
export const tradeDate = time => marketDay.format(time);
export const shiftDate = (date, days) => new Date(Date.parse(date+'T00:00:00Z')+days*86400000).toISOString().slice(0,10);

function statementPeriod(header) {
  const range=/\bsince\s+(\d{1,2}\/\d{1,2}\/\d{2,4})\s+through\s+(\d{1,2}\/\d{1,2}\/\d{2,4})\b/i.exec(header);
  if(!range)return null;
  const dates=range.slice(1).map(value=>{
    const [month,day,year]=value.split('/');
    const iso=(year.length===2?'20':'')+year+'-'+month.padStart(2,'0')+'-'+day.padStart(2,'0');
    const time=Date.parse(iso+'T00:00:00Z');
    return Number.isFinite(time) && new Date(time).toISOString().slice(0,10)===iso?iso:null;
  });
  return dates.every(Boolean) && dates[0]<=dates[1]?{start:dates[0],end:dates[1]}:null;
}

export function addStatementPeriod(history,account,period) {
  if(!period)return;
  history.statementPeriods??={};
  const ranges=[...(history.statementPeriods[account] || []),period].sort((a,b)=>a.start.localeCompare(b.start));
  const merged=[];
  for(const range of ranges){
    const last=merged.at(-1);
    if(!last || range.start>shiftDate(last.end,1))merged.push({...range});
    else if(range.end>last.end)last.end=range.end;
  }
  history.statementPeriods[account]=merged;
}
export const canonical = symbol => symbol.trim().toUpperCase().replace(/[/\-]/g, '.');

function reconcileSplits(groups, fills) {
  const index = new Map();
  for (const f of fills) {
    const key = [f.symbol,f.qty,f.time].join('|');
    if (!index.has(key)) index.set(key,[]);
    index.get(key).push(f);
  }
  const claims = new Map();
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    const qty = rows.reduce((n,r)=>n+r.qty,0);
    const average = rows.reduce((n,r)=>n+r.price*r.qty,0)/qty;
    const times = new Set(rows.flatMap(r=>[r.time-1000,r.time,r.time+1000]));
    const candidates = [...times].flatMap(t=>index.get([rows[0].symbol,qty,t].join('|')) || [])
      .filter(f=>Math.abs(f.price-average)<=0.000000006);
    for (const f of candidates) {
      if (!claims.has(f)) claims.set(f,[]);
      claims.get(f).push({rows,unique:candidates.length===1});
    }
  }
  for (const [fill,choices] of claims) {
    if (choices.length===1 && choices[0].unique) book(fill,choices[0].rows);
  }
}

function book(fill, rows) {
  fill.cents = rows.reduce((n,r)=>n+r.cents,0);
  fill.cashIds = rows.map(r=>r.id);
  for (const row of rows) row.used = true;
}

function pairCash(fills,cash) {
  reconcileSplits(Map.groupBy(cash.filter(r=>r.referenceGroup),r=>r.referenceGroup),fills);
  const booked = new Map();
  for (const r of cash.filter(r=>!r.used)) {
    const key = fillKey(r.time,r.symbol,r.qty,r.price);
    if (!booked.has(key)) booked.set(key,[]);
    booked.get(key).push(r);
  }
  const exact=Map.groupBy(fills.filter(f=>f.cents===null),f=>fillKey(f.time,f.symbol,f.qty,f.price));
  for(const [key,batch] of exact){
    const rows=booked.get(key);
    if(!rows || rows.length!==batch.length)continue;
    if(new Set(rows.map(r=>r.cents)).size>1 && new Set(batch.map(f=>f.opening)).size>1)continue;
    batch.forEach((fill,i)=>book(fill,[rows[i]]));
    booked.delete(key);
  }
  // A cash posting can trail execution by one second. Only accept a unique match.
  const claims = new Map();
  for (const fill of fills.filter(f => f.cents === null)) {
    if(booked.has(fillKey(fill.time,fill.symbol,fill.qty,fill.price)))continue;
    const keys = [-1000,1000].map(d => fillKey(fill.time+d,fill.symbol,fill.qty,fill.price)).filter(k => booked.get(k)?.length);
    for (const key of keys) {
      if (!claims.has(key)) claims.set(key, []);
      claims.get(key).push({fill, unique:keys.length === 1});
    }
  }
  for (const [key, list] of claims) {
    const entries = booked.get(key);
    if (!exact.has(key) && entries.length === 1 && list.length === 1 && list[0].unique) book(list[0].fill,[entries.shift()]);
  }
}

export function parseStatement(csv, zone = 'America/New_York', accountType = 'auto') {
  if (!zones.includes(zone) || !['auto','taxable','retirement','other-retirement'].includes(accountType)) throw Error('Check the time zone and account type.');
  const rows = csvRows(csv.replace(/^\uFEFF/, ''));
  const header=rows[0]?.[0]?.trim() || '';
  const accountTitle = /^(Account Statement|Today['’]s Trade Activity) for (.+?)\s+\(([^)]*)\)/i.exec(header);
  if (!accountTitle) throw Error('Choose a thinkorswim Account Statement or Today’s Trade Activity CSV.');
  const daily=accountTitle[1].toLowerCase()!=='account statement';
  const account = digest(accountTitle[2].trim());
  const period=daily?null:statementPeriod(header);
  const title = accountTitle[3].trim().replace(/\.{3}$|…$/,'').trim();
  let detected, registration;
  if (/^Roth (?:IRA|Contributory(?: IRA)?|Conversion(?: IRA)?)$/i.test(title)) {
    detected='retirement';registration='Roth IRA';
  } else if (/^(?:Traditional IRA|Rollover IRA|Contributory IRA|IRA)$/i.test(title)) {
    detected='retirement';registration='IRA';
  } else if (/^(?:Individual|Joint Tenants with Rights of Survivorship|Joint Tenants in Common)$/i.test(title)) {
    detected='taxable';registration='Taxable';
  }
  if (detected && accountType!=='auto' && accountType!==detected)
    throw Error('The statement identifies this as '+registration+'. Choose “Detect from statement” or the matching account type.');
  if (accountType==='auto' && !detected)throw Error('Choose the account type manually. The statement header does not identify a supported registration.');
  accountType=detected || accountType;
  const trades = section(rows, daily?'Filled Orders':'Account Trade History', ['Exec Time','Type','Symbol','Side','Qty','Price','Pos Effect'],!daily);
  const ledger = daily?[]:section(rows, 'Cash Balance', ['DATE','TIME','TYPE','DESCRIPTION','AMOUNT','Misc Fees','Commissions & Fees']);
  const marks = new Map((daily?[]:section(rows,'Profits and Losses',['Symbol','Mark Value'],true))
    .filter(r=>r.Symbol).map(r=>[canonical(r.Symbol),r['Mark Value']]));
  const issues = new Map();
  const issue = (symbol, reason) => issues.set(symbol + '|' + reason, {symbol, reason});
  const cash = [], referenceCounts = new Map(), occurrences = new Map();
  const netShares = new Map(), sequence = new Map();
  let unsupportedCash = 0;
  for (const r of ledger) {
    if (r.TYPE !== 'TRD') continue;
    const m = /^(BOT|SOLD)\s+([+-]?[\d,.]+)\s+(\S+)\s+@([\d.,]+)\s*$/i.exec(r.DESCRIPTION);
    if (!m) { unsupportedCash++; continue; }
    const time = timestamp(r.DATE+' '+r.TIME, zone);
    const qty = Math.abs(number(m[2])) * (m[1].toUpperCase() === 'BOT' ? 1 : -1);
    const symbol = canonical(m[3]);
    const price = number(m[4]);
    const cents = ['AMOUNT','Misc Fees','Commissions & Fees'].reduce((sum,k) => sum + Math.round(number(r[k] || '0') * 100), 0);
    const ref = r['REF #'] || '';
    const identity = JSON.stringify([account,ref,time,symbol,qty,price,cents]);
    const occurrence = (occurrences.get(identity) || 0)+1;
    occurrences.set(identity,occurrence);
    const orderKey = symbol+'|'+time;
    const order = sequence.get(orderKey) || 0;
    sequence.set(orderKey,order+1);
    const gross = number(r.AMOUNT);
    // TOS distributes rounded pennies among partial fills. Use the posted amount for basis and proceeds.
    const stockCash = /^[A-Z][A-Z0-9.]{0,23}$/.test(symbol) && Number.isSafeInteger(qty) && qty!==0 &&
      price>0 && Math.abs(gross+qty*price)<=0.010001;
    const entry = {time,symbol,qty,price,cents,postedGrossCents:Math.round(gross*100),order,stockCash,id:digest(identity+'|'+occurrence)};
    netShares.set(symbol,(netShares.get(symbol)||0)+qty);
    cash.push(entry);
    if (ref && ref!=='--') {
      const key = JSON.stringify([r.DATE,symbol,Math.sign(qty),ref]);
      const slot=referenceCounts.get(key) || 0;
      entry.referenceGroup = digest(account+'|'+key);
      entry.referenceSlot = digest(account+'|'+key+'|'+slot);
      referenceCounts.set(key,slot+1);
    }
  }
  const fills = [];
  // TOS lists equal-second executions newest first.
  for (const r of trades.reverse()) {
    const symbol = canonical(r.Symbol);
    const stockSymbol=/^[A-Z0-9][A-Z0-9.]{0,23}$/.test(symbol);
    if (!['STOCK','ETF'].includes(r.Type)) {
      if(stockSymbol)issue(symbol, 'Related non-stock execution requires review');
      continue;
    }
    if (!stockSymbol) throw Error('Unrecognized trade symbol. Check the statement format.');
    const qty = number(r.Qty), price = number(r.Price), time = timestamp(r['Exec Time'],zone);
    if (!Number.isSafeInteger(qty) || !qty || price <= 0 || r.Side !== (qty > 0 ? 'BUY' : 'SELL') ||
        !['TO OPEN','TO CLOSE'].includes(r['Pos Effect'])) {
      issue(symbol, 'Unsupported stock fill or fractional quantity');
      continue;
    }
    const fill={account,symbol,time,qty,price,opening:r['Pos Effect']==='TO OPEN',cents:null};
    if(daily){
      fill.dailyActivity=true;
      if(r.Amount && r.Amount!=='-')fill.grossCents=-Math.sign(qty)*Math.round(Math.abs(number(r.Amount))*100);
    }
    if(r.Type==='ETF')fill.instrument='ETF';
    fills.push(fill);
  }
  pairCash(fills,cash.filter(r=>r.stockCash));
  const first = cash.length?trades.reduce((earliest,r)=>Math.min(earliest,timestamp(r['Exec Time'],zone)),Infinity):Infinity;
  const unmatched = [], cashDetails = {}, unmatchedDetails = {};
  let recovered = 0;
  for (const row of cash) {
    // Inside the execution period an unpaired posting may be one leg of an ambiguous fill.
    const earlier = row.time < first-1000;
    const recover = !row.used && earlier && row.stockCash && marks.has(row.symbol);
    const {id,time,symbol,qty,price,cents,order,referenceGroup,referenceSlot} = row;
    const detail = {account,time,symbol,qty,price,cents,postedGrossCents:row.postedGrossCents,order,referenceGroup,referenceSlot};
    if (!row.used && !recover) {
      unmatched.push(row);
      if(row.stockCash)unmatchedDetails[id]=detail;
      continue;
    }
    if (recover) {
      recovered++;
      detail.cashOnly = true;
      const mark = marks.get(symbol);
      detail.flatEvidence = !unsupportedCash && /^\$?0(?:\.0+)?$/.test(mark) && netShares.get(symbol)===0;
    }
    cashDetails[id] = detail;
  }
  if(daily && !trades.length)throw Error('The Filled Orders section is empty. There are no executions to import.');
  if (!trades.length && !cash.some(r=>r.stockCash) && !(period && !ledger.some(r=>r.TYPE==='TRD'))) throw Error('No supported stock trade records found.');
  return {account,accountType,registration,period,daily,fills,issues:[...issues.values()],executionRows:trades.length,cashRows:ledger.length,
    cashDetails,unmatchedDetails,recovered,unsupportedCash,unmatchedPostings:unmatched,
    unpairedInPeriod:unmatched.filter(r=>r.time>=first-1000).map(r=>r.id),
    pendingCash:Object.fromEntries(unmatched.map(r=>[r.id,r.symbol])),
    earlierCash:unmatched.filter(r=>r.time<first).length};
}

export const emptyHistory = () => ({accounts:{}, batches:{}, issues:[], imports:[]});

// One row per cash fill, with execution metadata when available. Older imports can contain execution summaries only.
export function ledgerFills(history) {
  const details = history.cashDetails || {};
  const used = new Set(), fills = [];
  for (const batch of Object.values(history.batches)) for (const f of batch) {
    const ids = f.cashIds || [];
    for(const id of ids){
      if(used.has(id))throw Error('A cash posting was claimed by multiple executions for '+f.symbol+'.');
      used.add(id);
    }
    if (!ids.length || !ids.every(id=>details[id])) {
      fills.push(f);
      continue;
    }
    // Single postings can trail execution. A linked split whose final posting
    // agrees with the summary also provides evidence for its earlier partials.
    const timedParts=ids.length>1 && ids.every(id=>details[id].referenceSlot &&
      tradeDate(details[id].time)===tradeDate(f.time)) &&
      ids.some(id=>Math.abs(details[id].time-f.time)<=1000);
    const finishesAtSummary=timedParts && ids.every(id=>details[id].time<=f.time) && ids.some(id=>details[id].time===f.time);
    for (const id of ids) {
      const posting=details[id].time;
      const time=timedParts && (finishesAtSummary || Math.abs(posting-f.time)>1000)?posting:f.time;
      fills.push({...details[id],postingTime:details[id].time,time,opening:f.opening,
        instrument:f.instrument,dailyActivity:f.dailyActivity || (f.grossCents!=null && f.brokerOpened==null),cashOnly:false,executionTime:f.time});
    }
  }
  for (const [id,row] of Object.entries(details))
    if (!used.has(id) && row.cashOnly && !history.pendingCash?.[id]) fills.push({...row,opening:null});
  fills.sort((a,b)=>a.time-b.time || a.account.localeCompare(b.account) ||
    a.symbol.localeCompare(b.symbol) || Number(!!a.cashOnly)-Number(!!b.cashOnly) ||
    (a.cashOnly && b.cashOnly ? a.order-b.order : 0));
  for(let i=0;i<fills.length;){
    const first=fills[i];
    let end=i+1;
    while(end<fills.length && fills[end].time===first.time && fills[end].account===first.account && fills[end].symbol===first.symbol)end++;
    if(end>i+1){
      const tied=fills.slice(i,end);
      if(tied.some(f=>f.executionTime!=null && f.executionTime!==f.time)){
        const confirmed=tied.filter(f=>f.time===f.executionTime);
        if(tied.every(f=>f.postingTime===f.time && Number.isInteger(f.order)) &&
            new Set(tied.map(f=>f.order)).size===tied.length && confirmed.every((f,j)=>!j || confirmed[j-1].order<f.order)){
          tied.sort((a,b)=>a.order-b.order).forEach((f,j)=>fills[i+j]=f);
        }else fills[i]={...first,splitTimingReview:true};
      }
    }
    i=end;
  }
  return fills;
}

const sameExecution=(a,b)=>a.qty===b.qty && a.price===b.price && a.opening===b.opening;

// Callers already grouped by account, ticker and timestamp. Identity, including
// the position effect, must match before cash can move with an execution.
export function alignExecutionPair(reference,rows){
  if(reference?.length===2 && rows?.length===2 && reference[0].opening!==reference[1].opening &&
      reference[0].qty*reference[1].qty<0 && sameExecution(reference[0],rows[1]) && sameExecution(reference[1],rows[0]))
    return [rows[1],rows[0]];
  return rows;
}

export function mergeStatement(current, statement, filename, conflicts) {
  const next = structuredClone(current);
  const {account,accountType} = statement;
  const savedType=next.accounts[account], verified=next.registrations?.[account];
  if (savedType && savedType !== accountType && (verified || !statement.registration))
    throw Error('This account was previously imported with a different account type.');
  if(statement.registration) {
    next.registrations ??= {};
    next.registrations[account]=statement.registration;
  }
  next.accounts[account] = accountType;
  addStatementPeriod(next,account,statement.period);
  const incoming = new Map();
  function conflict(message,saved,uploaded){
    if(!conflicts)throw Error(message);
    conflicts.push({message,symbol:uploaded[0].symbol,time:uploaded[0].time,saved,uploaded});
  }
  for (const f of statement.fills) {
    const key = [account,f.symbol,f.time].join('|');
    if (!incoming.has(key)) incoming.set(key, []);
    incoming.get(key).push({...f});
  }
  for (const [key, uploaded] of incoming) {
    let batch=uploaded,previous=next.batches[key];
    if (previous) {
      if(statement.daily)batch=alignExecutionPair(previous,batch);
      else if(previous.every(f=>f.dailyActivity))previous=alignExecutionPair(batch,previous);
      if (previous.length !== batch.length || !batch.every((f,i) => sameExecution(f,previous[i]))) {
        conflict('Overlapping exports disagree on fills in the same second for '+batch[0].symbol+'. Import a consistent statement range.',previous,batch);
        continue;
      }
      batch.forEach((f,i) => {
        if(previous[i].dailyActivity)f.dailyActivity=true;
        if(f.grossCents==null && previous[i].grossCents!=null)f.grossCents=previous[i].grossCents;
        if (f.cents === null) Object.assign(f,previous[i]);
        else if (previous[i].cashIds && (f.cents !== previous[i].cents ||
          f.cashIds.slice().sort().join() !== previous[i].cashIds.slice().sort().join()))
          conflict('Overlapping cash postings disagree for '+f.symbol+'. Check the statement exports.',[previous[i]],[f]);
      });
    }
    next.batches[key] = batch;
  }
  next.pendingCash = {...next.pendingCash,...statement.pendingCash};
  next.pendingCashAccounts??={};
  for(const id of Object.keys(statement.pendingCash || {}))next.pendingCashAccounts[id]=account;
  const inPeriod = new Set([...(next.unpairedInPeriod || []),...(statement.unpairedInPeriod || [])]);
  next.cashDetails ??= {};
  next.unmatchedDetails ??= {};
  const savedDetails={...next.unmatchedDetails,...next.cashDetails};
  const slots = new Map(Object.entries(savedDetails).filter(([,r])=>r.referenceSlot).map(([id,r])=>[r.referenceSlot,id]));
  for (const [id,r] of Object.entries({...statement.unmatchedDetails,...statement.cashDetails})) {
    if (r.referenceSlot && slots.has(r.referenceSlot) && slots.get(r.referenceSlot)!==id)
      conflict('Overlapping cash postings disagree for '+r.symbol+'. Check the statement exports.',[savedDetails[slots.get(r.referenceSlot)]],[r]);
    if(statement.unmatchedDetails?.[id]){
      if(!next.cashDetails[id])next.unmatchedDetails[id]=r;
      else if(next.cashDetails[id].cashOnly && !inPeriod.has(id))delete next.pendingCash[id];
      continue;
    }
    const old = next.cashDetails[id];
    next.cashDetails[id] = {...r,flatEvidence:old?.flatEvidence || r.flatEvidence};
    if (!inPeriod.has(id)) delete next.pendingCash[id];
  }
  if(conflicts?.length)return null;
  const unpriced=[],claimed=new Set();
  for (const batch of Object.values(next.batches))for(const f of batch){
    if(f.account!==account)continue;
    if(f.cents===null)unpriced.push(f);
    for(const id of f.cashIds || [])claimed.add(id);
  }
  if(unpriced.length){
    const available={...next.unmatchedDetails,...next.cashDetails};
    const symbols=new Set(unpriced.map(f=>f.symbol));
    const usedGroups=new Set([...claimed].map(id=>available[id]?.referenceGroup).filter(Boolean));
    const rows=Object.entries(available).filter(([id,r])=>r.account===account && symbols.has(r.symbol) &&
        !claimed.has(id) && (r.cashOnly || next.unmatchedDetails[id] || next.pendingCash[id]))
      .map(([id,r])=>({...r,id,referenceGroup:usedGroups.has(r.referenceGroup)?undefined:r.referenceGroup}))
      .sort((a,b)=>a.time-b.time || a.order-b.order);
    unpriced.sort((a,b)=>a.time-b.time);
    pairCash(unpriced,rows);
    for(const row of rows)if(row.used){
      claimed.add(row.id);
      next.cashDetails[row.id]=available[row.id];
    }
  }
  for(const id of claimed){delete next.pendingCash[id];delete next.unmatchedDetails[id];inPeriod.delete(id);}
  for(const id of Object.keys(statement.cashDetails || {}))delete next.unmatchedDetails[id];
  next.unpairedInPeriod = [...inPeriod];
  for(const id of Object.keys(next.pendingCashAccounts))if(!next.pendingCash[id])delete next.pendingCashAccounts[id];
  for (const item of statement.issues) {
    if (!next.issues.some(i => i.account === account && i.symbol === item.symbol && i.reason === item.reason))
      next.issues.push({...item,account});
  }
  next.imports = [{name:filename, account, at:Date.now(), fills:statement.fills.length,executionRows:statement.executionRows,
    symbols:new Set([...statement.fills,...Object.values(statement.cashDetails || {})].map(f=>f.symbol)).size,
    recovered:statement.recovered || 0,posted:Object.keys(statement.cashDetails || {}).length,
    reconciled:statement.fills.filter(f=>f.cents!==null).length},
    ...next.imports.filter(item => item.account !== account || item.name !== filename)].slice(0,100);
  return next;
}


