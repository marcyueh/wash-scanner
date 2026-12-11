import {$,el,metrics,money,price,request,safe,stamp,table,ticker,message} from './ui.js';
import {renderCalendar} from './calendar.js';
import {showAudit,showConflicts} from './import-preview.js';

let washTab='open', currentAnalysis, tradeRequest=0, page=1, basisPage=1, searchTimer;
let selectedYear='all';
let sourceState,scope='all',scopeRequest=0;
const tradeSort={fills:{key:'time',direction:'desc'},rounds:{key:'exit',direction:'desc'},combined:{key:'latest',direction:'desc'}};
const sortKeys={fills:['symbol','time','disallowed','side','shares','price','cash','pnl','adjustment','after','account'],
  rounds:['symbol','side','exit','duration','shares','entryPrice','exitPrice','pnl','disallowed','fills','account'],
  combined:['symbol','trades','latest','pnl','disallowed','pending','clearDate']};
const sourceDate=new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
const easternDate=new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:'America/New_York'});
function displayDate(iso){return iso?sourceDate.format(new Date(iso+'T00:00:00Z')):'—';}
function matchedSalesLabel(rows){
  const rothOnly=rows.every(r=>r.replacementAccount.endsWith(' · Roth IRA'));
  return rothOnly?'Matched Roth sales – tax treatment pending':'Matched IRA sales – tax treatment pending';
}
const settlementNote='Short-loss windows use estimated regular-way settlement of the cover (T+1 for trades from May 28, 2024).';
function rangeText(range){
  if(!range)return '—';
  return range.max-range.min<1e-7?money(range.min):money(range.min)+'–'+money(range.max);
}
function totalRange(amount,extra){
  return {min:amount+(extra?.min??0),max:amount+(extra?.max??0)};
}
function matchAmount(state,cents,symbol,permanent=false,range){
  const label=range?rangeText(range):money(cents);
  if(!(range?.max??cents))return label;
  const button=el('button',label,'pending-link');
  button.type='button';button.setAttribute('aria-haspopup','dialog');
  button.setAttribute('aria-label','View '+label+(permanent?' in permanent IRA matches':' in matched sales with tax treatment pending')+(symbol?' for '+symbol:''));
  button.onclick=()=>permanent?showPermanent(state,symbol):showPending(state,symbol);
  return button;
}
const accountViews={all:'All accounts',regular:'Regular',roth:'Roth',tradestation:'TradeStation'};
const countMatches=n=>n+(n===1?' match':' matches');
function tradeAccount(state,account){
  return state.mode==='live' && account.startsWith('Account ')?'TOS '+account:account;
}
function matchedTrade(state,account,time){
  const cell=el('div',tradeAccount(state,account),'matched-trade');
  cell.append(el('small',stamp(time)));
  return cell;
}
function showPermanent(state,symbol){
  const h=state.history;
  const totals=h.bySymbol.filter(r=>(r.outcome?.permanent.max??r.permanent)>0 && (!symbol || r.symbol===symbol))
    .sort((a,b)=>(b.outcome?.permanent.max??b.permanent)-(a.outcome?.permanent.max??a.permanent) || a.symbol.localeCompare(b.symbol));
  const rows=symbol?h.permanentMatches.filter(r=>r.symbol===symbol):h.permanentMatches;
  const bySymbol=Map.groupBy(rows,r=>r.symbol);
  const amount=symbol?(totals[0].outcome?.permanent??totalRange(totals[0].permanent)):totalRange(h.permanentCents,h.additionalRanges?.permanent);
  $('permanentSummary').textContent=[...(h.year && h.year!=='all'?[h.year]:[]),accountViews[h.scope],rangeText(amount),
    totals.length+(totals.length===1?' symbol':' symbols'),rows.length+' itemized'].join(' · ');
  $('permanentGroups').replaceChildren(...totals.map(total=>{
    const matches=bySymbol.get(total.symbol) || [];
    const group=el('details'),summary=el('summary');
    summary.append(el('strong',total.symbol),el('span',matches.length?countMatches(matches.length):'Modeled total'),el('b',rangeText(total.outcome?.permanent??totalRange(total.permanent))));
    const wrap=el('div',null,'table-wrap');
    group.append(summary,wrap);
    function renderMatches(){
      if(!group.open || wrap.childElementCount)return;
      if(!matches.length){wrap.append(el('p','The modeled trades give the amount shown. Individual match details need broker confirmation.'));return;}
      table(wrap,['Taxable loss sale (ET)','Matched IRA buy (ET)','Matched shares','Disallowed loss'],
        matches.map(r=>[matchedTrade(state,r.saleAccount,r.sale),matchedTrade(state,r.replacementAccount,r.replacement),
          r.qty,money(r.cents)]),'');
    }
    group.ontoggle=renderMatches;
    if(totals.length===1){group.open=true;renderMatches();}
    return group;
  }));
  $('permanentDialog').showModal();
}
function showPending(state,symbol){
  const h=state.history;
  const rows=h.basisReview.filter(r=>!symbol || r.symbol===symbol).sort((a,b)=>b.sale-a.sale || b.replacement-a.replacement);
  const groups=new Map();
  for(const r of rows){
    const pair=tradeAccount(state,r.saleAccount)+' → '+tradeAccount(state,r.replacementAccount);
    const group=groups.get(pair) || {count:0,cents:0};
    group.count++;group.cents+=r.cents;groups.set(pair,group);
  }
  const view=accountViews[h.scope];
  $('pendingTitle').textContent=(symbol?symbol+' · ':'')+matchedSalesLabel(rows);
  const selected=symbol?h.bySymbol.find(t=>t.symbol===symbol):null;
  const amount=selected?(selected.outcome?.pending??totalRange(selected.pending)):totalRange(h.pendingCents,h.additionalRanges?.pending);
  $('pendingSummary').textContent=[...(h.year && h.year!=='all'?[h.year]:[]),view,rangeText(amount)+' total',countMatches(rows.length)+' itemized for '+money(rows.reduce((sum,r)=>sum+r.cents,0))].join(' · ');
  $('pendingPairs').replaceChildren(...[...groups].map(([pair,g])=>el('p',pair+' · '+countMatches(g.count)+' · '+money(g.cents))));
  for(const t of h.bySymbol.filter(t=>t.outcome && t.outcome.pending.max>0 && (!symbol || t.symbol===symbol)))
    if(!rows.some(r=>r.symbol===t.symbol))$('pendingPairs').append(el('p',t.symbol+' · '+rangeText(t.outcome.pending)+' across possible match sequences'));
  table($('pendingRows'),['Symbol','Taxable short cover (ET)','Estimated settlement','Matched IRA stock sale (ET)','Shares matched','Matched loss'],
    rows.map(r=>[ticker(r.symbol),matchedTrade(state,r.saleAccount,r.sale),displayDate(r.completion),matchedTrade(state,r.replacementAccount,r.replacement),r.qty,money(r.cents)]),'No matched IRA sales in this selection.');
  $('pendingRows').onclick=e=>{if(e.target.closest('.symbol-link'))$('pendingDialog').close();};
  $('pendingDialog').showModal();
}
function syncYearSelectors(state){
  const sources=state.history.sources || [];
  const current=Number(easternDate.format(state.history.asOf).slice(0,4));
  const years=new Set([current,current+1,...(state.history.lossYears??[]).map(Number)]);
  for(const s of sources){
    for(const year of Object.keys(s.fillYears??{}))years.add(Number(year));
    for(const p of [...s.periods,...(s.requestedSince && s.through?[{start:s.requestedSince,end:s.through}]:[])]){
      for(let y=Number(p.start.slice(0,4));y<=Number(p.end.slice(0,4));y++)years.add(y);
    }
  }
  const options=['all',...[...years].sort((a,b)=>b-a).map(String)];
  if(!options.includes(selectedYear))selectedYear='all';
  for(const id of ['analysisYear','historyYear']){
    const select=$(id);
    if([...select.options].map(o=>o.value).join()!==options.join())
      select.replaceChildren(...options.map(y=>new Option(y==='all'?'All years':y,y)));
    select.value=selectedYear;
  }
}
function reportCoverage(target,sources,year,mode){
  const start=year+'-01-01',end=year+'-12-31',next=String(Number(year)+1);
  const formatSpan=(a,b)=>a===b?displayDate(a):displayDate(a)+' – '+displayDate(b);
  function intervals(periods,from,to){
    return periods.filter(p=>p.end>=from && p.start<=to).map(p=>formatSpan(p.start<from?from:p.start,p.end>to?to:p.end)).join(' · ');
  }
  const rows=sources.map(s=>{
    const account=mode==='sample'?'Sample · '+s.label:s.broker?s.label:'TOS · '+s.label;
    const periods=s.basis==='sync' && s.requestedSince?[{start:s.requestedSince,end:s.through}]:s.periods;
    const label=s.broker?'Broker request':'Statement';
    const span=year==='all'?periods.map(p=>formatSpan(p.start,p.end)).join(' · '):intervals(periods,start,end);
    const fills=year==='all'?s:s.fillYears?.[year];
    const dates=fills?.first!=null?formatSpan(easternDate.format(fills.first),easternDate.format(fills.last)):'No recorded fills';
    const fields=[account,span?label+' · '+span:'No documented period',dates,displayDate(s.through)];
    if(year!=='all')fields.push(intervals(periods,next+'-01-01',next+'-01-30') || 'No documented period');
    return fields;
  });
  table(target,['Account','Statement / requested sync dates','First – last recorded fill','Latest source date',
    ...(year==='all'?[]:['Following Jan 1–30'])],rows,'No account records in this view.');
}
function renderSourceDates(h,mode){
  $('cutoffNote').hidden=selectedYear!=='all';
  if(selectedYear!=='all'){
    $('cutoffSummary').textContent=selectedYear+' coverage by account. January records can match December losses.';
    reportCoverage($('sourceDates'),h.sources,selectedYear,mode);return;
  }
  const today=easternDate.format(h.asOf);
  $('cutoffSummary').textContent='For a buy on '+displayDate(today)+', check loss sales from '+displayDate(h.lookbackStart)+' through '+displayDate(today)+' (inclusive).';
  const rows=(h.sources || []).map(s=>{
    const details=el('div');
    if(s.basis==='sync'){
      details.append(el('span','Synced '+stamp(s.checkedAt)+' ET'));
      if(s.requestedSince)details.append(el('small','History requested from '+displayDate(s.requestedSince)));
    }else{
      for(const p of s.periods)details.append(el('div',displayDate(p.start)+' – '+displayDate(p.end)));
      if(s.basis==='fills')details.append(el('small',s.last?'Latest date inferred from fills':'No dated records'));
      else if(s.periods.at(-1).start>s.cutoff)details.append(el('small','Latest statement range covers only part of this lookback'));
    }
    const through=el('div',displayDate(s.through));
    if(s.through && s.through<today)through.append(el('small','Earlier than analysis date'));
    const account=mode==='sample'?'Sample · '+s.label:s.broker?s.label:'TOS · '+s.label;
    return [account,details,s.last==null?'—':displayDate(easternDate.format(s.last)),through,displayDate(s.cutoff)];
  });
  table($('sourceDates'),['Source','Statement period or sync (ET)','Latest fill','Data through','Source cutoff (inclusive)'],rows,'No source records for this selection.');
}
export function showAnalysis(state) {
  sourceState=state;
  syncYearSelectors(state);
  reportCoverage($('historySources'),state.history.sources??[],selectedYear,state.mode);
  const ticket=++scopeRequest;
  for(const button of $('accountTabs').querySelectorAll('button'))button.setAttribute('aria-pressed',String(button.dataset.account===scope));
  $('accountNote').textContent=scope==='all'?'Combined across this profile’s accounts.':'Matches include losses or replacements in this account. Cross-account matches can appear in both account views.';
  if(scope==='all' && selectedYear==='all'){renderAnalysis(state);return;}
  currentAnalysis=null;
  $('cutoffSummary').textContent='Loading source dates…';$('sourceDates').replaceChildren();
  $('washMetrics').replaceChildren();$('washRows').replaceChildren();$('washCoverage').textContent='Loading account…';$('washNote').textContent='';
  request('analysis',state.mode,undefined,{account:scope,year:selectedYear}).then(h=>{
    if(ticket!==scopeRequest)return;
    if(selectedYear!=='all' && h.year!==selectedYear)throw Error('Restart the local server to load tax-year reporting.');
    renderAnalysis({...state,history:{...state.history,...h}});
  }).catch(e=>{if(ticket===scopeRequest)$('washCoverage').textContent=e.message;});
}
function renderAnalysis(state) {
  currentAnalysis=state;
  const h=state.history;
  const annual=h.year && h.year!=='all';
  const salesLabel=matchedSalesLabel(h.basisReview);
  renderSourceDates(h,state.mode);
  const ready=scope==='all'?(state.mode==='sample' || h.imports.length>0):!!(h.last || h.review.length);
  const atRisk=h.riskCents??h.open.reduce((sum,row)=>sum+row.cents,0),ranges=h.additionalRanges;
  const metricsTitle=annual?h.year+' · ':'';
  const tiles=[
    ['Total exposure',ready?(h.totalExposure?rangeText(h.totalExposure):money(atRisk+h.permanentCents)):'—','Loss at risk + permanent IRA loss, including modeled amounts'],
    ['Loss at risk',ready?rangeText(totalRange(atRisk,ranges?.risk)):'—','Remaining taxable loss exposed to a qualifying replacement'],
    ['Permanent IRA loss',ready && h.hasIra?matchAmount(state,h.permanentCents,null,true,totalRange(h.permanentCents,ranges?.permanent)):'—',h.hasIra?'Taxable losses matched to IRA purchases':'No IRA records imported'],
    [salesLabel,ready?matchAmount(state,h.pendingCents,null,false,totalRange(h.pendingCents,ranges?.pending)):'—','Paired taxable short losses · tax treatment pending'],
    ['Still deferred',ready?rangeText(totalRange(h.carried,ranges?.carried)):'—','Basis carried into open taxable lots'],
    ['Historical wash-sale adjustments',ready?rangeText(totalRange(h.matchedCents,ranges?.historical)):'—','Includes successive transfers of a loss']
  ];
  const shown=annual?[tiles[5],tiles[2],tiles[3]]:tiles;
  metrics($('washMetrics'),shown.map(([name,value,detail])=>[metricsTitle+name,value,detail]));
  $('washCoverage').textContent=h.last?(state.mode==='sample'?'Sample records':'Imported records')+' · Latest fill '+stamp(h.last)+' ET':'No stock fills available';
  if (ready && Number.isInteger(h.resolvedSymbols))
    $('washCoverage').textContent+=' · '+h.resolvedSymbols+' fully resolved · '+(h.outcomeSymbols||0)+' with modeled totals · '+(h.partialSymbols||0)+' partial · '+(h.review.length-(h.partialSymbols||0)-(h.outcomeSymbols||0))+' excluded';
  if(annual)$('washCoverage').textContent=h.year+' loss sales · Short losses use estimated completion dates. Open windows, replacements, review and calendar use all years.';
  for(const b of $('analysisTabs').querySelectorAll('button')) {
    if(b.dataset.tab==='review')b.textContent='Needs review ('+h.review.length+')';
    if(b.dataset.tab==='pending')b.textContent=salesLabel+' ('+h.basisReview.length+')';
    if(b.dataset.tab==='basis')b.textContent='Recalculated sales ('+(h.repriced?.length || 0)+')';
    const active=b.dataset.tab===washTab;b.classList.toggle('active',active);b.setAttribute('aria-pressed',String(active));
  }
  if(!ready){
    if(scope!=='all'){
      $('washRows').replaceChildren(el('p','No records for this account in the selected data source.','empty'));
      $('washNote').textContent=scope==='tradestation'?'Use Settings in Live market to link your brokerage account.':'Check the statement registration in the import log.';
      return;
    }
    const link=el('a','Import your first statement','outline');link.href='#import';
    const box=el('div',null,'empty');box.append(link);
    $('washRows').replaceChildren(box);$('washNote').textContent='Live analysis becomes available after importing a statement.';
  }else if(washTab==='calendar'){
    renderCalendar($('washRows'),state,()=>{washTab='review';renderAnalysis(state);});
    $('washNote').textContent='Each symbol appears once, on the first day outside its last open window in this account view. Dates assume no further losses. Use All accounts for the combined date.';
  }else if(washTab==='open') {
    table($('washRows'),['Symbol','Replacement action','Shares','Loss at risk','Risk on 100 shares','Last loss trade (ET)','Outside window'],
      [...h.open,...(h.modeledWindows??[])].sort((a,b)=>b.cents-a.cents).map(r=>r.modeled?
        [ticker(r.symbol),r.action,'—',rangeText({min:r.cents,max:r.maxCents}),'—','Modeled','By '+r.clearDate]:
        [ticker(r.symbol),r.short?'Sell or short':'Buy',r.shares,money(r.cents),el('span',money(r.entryCents),'pill amber'),stamp(r.last),r.clearDate]),
      'No open loss windows in the resolved records.');
    $('washNote').textContent=settlementNote+' Dates assume no further losses. By symbol includes amounts whose individual lots still need confirmation.';
  } else if(washTab==='symbols') {
    const rows=h.bySymbol??[];
    if(annual){
      const affected=rows.filter(r=>['historical','permanent','pending'].some(k=>(r.outcome?.[k]?.max??r[k])>0));
      table($('washRows'),['Symbol','Historical disallowed','Permanent IRA',salesLabel],affected.map(r=>[ticker(r.symbol),r.outcome?rangeText(r.outcome.historical):money(r.historical),matchAmount(state,r.permanent,r.symbol,true,r.outcome?.permanent),matchAmount(state,r.pending,r.symbol,false,r.outcome?.pending)]),'No matched losses for '+h.year+' in this selection.');
      $('washNote').textContent='Totals follow the loss year across all replacement dates. Historical adjustments include successive transfers.';return;
    }
    table($('washRows'),['Symbol','Historical disallowed','Still deferred','Permanent IRA','Current loss at risk','Buy risk','Sell / short risk',salesLabel],
      rows.map(r=>r.outcome?[ticker(r.symbol),rangeText(r.outcome.historical),rangeText(r.outcome.carried),matchAmount(state,r.permanent,r.symbol,true,r.outcome.permanent),
        rangeText(r.outcome.risk),rangeText(r.outcome.buy),rangeText(r.outcome.sell),matchAmount(state,r.pending,r.symbol,false,r.outcome.pending)]:[ticker(r.symbol),money(r.historical),r.partial?'Needs review':money(r.carried),matchAmount(state,r.permanent,r.symbol,true),
        r.partial?'Needs review':money(r.buyRisk+r.shortRisk),r.partial?'Needs review':money(r.buyRisk),r.partial?'Needs review':money(r.shortRisk),
        r.partial && !r.pending?'Incomplete history':matchAmount(state,r.pending,r.symbol)]),
      'No confirmed matches, current loss windows, or pending adjustments in this selection.');
    $('washNote').textContent='Sorted by historical disallowed loss. Each total includes successive transfers. Buy and sell / short risk cover all remaining eligible shares. Select a symbol to see its executions across accounts. Unresolved records are listed under Needs review.';
  } else if(washTab==='carried') {
    table($('washRows'),['Symbol','Position','Opened (ET)','Remaining shares','Carried adjustment','Adjusted entry / share'],
      h.replacements.map(r=>[ticker(r.symbol),r.short?'Short':'Long',stamp(r.time),r.shares,money(r.adjustment),price(r.basis/100)]),'No itemized open replacement lots. Modeled amounts appear under By symbol.');
    $('washNote').textContent='A carried loss raises long cost basis or reduces short-sale proceeds.';
  } else if(washTab==='matches') {
    table($('washRows'),['Symbol','Loss account','Loss trade (ET)','Window anchor','Replacement account','Replacement','Replacement time (ET)','Shares','Matched loss','Treatment'],
      h.matches.map(r=>[ticker(r.symbol),r.saleAccount,stamp(r.sale),r.completion||'Sale date',r.replacementAccount,r.replacementKind||(r.short?'Sell short':'Buy'),stamp(r.replacement),r.qty,money(r.cents),
        r.treatment]),'No individually confirmed historical matches in this view.');
    const modeled=h.modeledMatchCount;
    $('washNote').textContent='Showing '+h.matches.length+' of '+h.matchCount+' itemized matches, including '+(h.shortMatchCount || 0)+' itemized short-loss matches.'+
      (modeled?.max?' Modeled sequences add '+(modeled.min===modeled.max?modeled.min:modeled.min+'–'+modeled.max)+' historical matches.':'');
  } else if(washTab==='basis'){
    const rows=h.repriced||[], pages=Math.max(1,Math.ceil(rows.length/50));
    basisPage=Math.min(basisPage,pages);
    table($('washRows'),['Symbol','Revised sale (ET)','Loss that revised it (ET)','Shares','P&L before','P&L after','Additional loss matched onward'],
      rows.slice((basisPage-1)*50,basisPage*50).map(r=>[ticker(r.symbol),stamp(r.replacement),stamp(r.sale),r.repricedShares,money(r.beforeCents),money(r.afterCents),money(r.forwardedAdditional)]),'No earlier sales required a basis adjustment.');
    if(pages>1) {
      const nav=el('div',null,'pager'),prev=el('button','Previous','outline'),next=el('button','Next','outline');
      prev.disabled=basisPage===1;next.disabled=basisPage===pages;
      prev.onclick=()=>{basisPage--;renderAnalysis(state);};next.onclick=()=>{basisPage++;renderAnalysis(state);};
      nav.append(prev,el('span','Page '+basisPage+' of '+pages),next);$('washRows').append(nav);
    }
    $('washNote').textContent='P&L covers the affected shares of each sale. The FIFO calculation passes revised losses to eligible shares and skips links that would send the same adjustment back to a closing fill in its chain.';
  } else if(washTab==='review'){
    table($('washRows'),['Symbol','Reason','Broker detail needed (ET)','Coverage'],
      [...h.review].sort((a,b)=>Number(!!a.outcome)-Number(!!b.outcome) || a.symbol.localeCompare(b.symbol)).map(r=>{
        const records=el('div',null,'review-records');
        for(const need of r.needed || []){
          records.append(el('div',need.record));
          const datesBox=need.intervals?.length>2?el('details'):records;
          if(datesBox!==records){
            datesBox.append(el('summary','View '+need.intervals.length+' time windows'));records.append(datesBox);
          }
          for(const w of need.intervals || []){
            const dates=[w.from,w.through].filter((t,i,values)=>t!=null && values.indexOf(t)===i).map(stamp);
            datesBox.append(el('small',[dates.join(' – '),w.shares && w.shares+' shares',w.accounts?.join(' / ')].filter(Boolean).join(' · ')));
          }
        }
        const coverage=r.outcome?'Risk '+rangeText(r.outcome.risk)+' · Permanent IRA '+rangeText(r.outcome.permanent)+' · Pending '+rangeText(r.outcome.pending):r.partialBefore?'Before '+stamp(r.partialBefore):'Excluded';
        if(r.prefix)records.append(el('small','Replay through the last complete order before '+stamp(r.prefix.before)+' ET gives '+rangeText(r.prefix.permanent)+' in permanent IRA matches. Excluded from totals until later trades reconcile.'));
        return [ticker(r.symbol),el('span',r.reason,'reason'),records,coverage];
      }),'No symbols need additional broker records.');
    $('washNote').textContent='Modeled totals use reported order-average prices. A single amount agrees across all tested sequences or dates. Ranges are reported separately from confirmed amounts. Individual fills can differ from the order average.';
  } else {
    table($('washRows'),['Symbol','Taxable loss account','Cover (ET)','Estimated settlement','IRA sale account','IRA sale (ET)','Shares','Matched loss'],
      h.basisReview.map(r=>[ticker(r.symbol),r.saleAccount,stamp(r.sale),displayDate(r.completion),r.replacementAccount,stamp(r.replacement),r.qty,money(r.cents)]),'No matched IRA sales in this selection.');
    $('washNote').textContent=settlementNote+' Matched sales with tax treatment pending are reported separately from permanent IRA loss.';
    for(const t of h.bySymbol.filter(t=>t.outcome && t.outcome.pending.max>0 && !h.basisReview.some(r=>r.symbol===t.symbol)))
      $('washRows').append(el('p',t.symbol+' · '+rangeText(t.outcome.pending)+' in modeled matches. Individual allocations need broker confirmation.','hint'));
  }
}
function fillDetailButton(f,text,cls){
  const button=el('button',text,cls+' pending-link');
  button.type='button';button.setAttribute('aria-haspopup','dialog');
  button.title='View matched fills for '+f.symbol;
  button.onclick=()=>{
    $('fillTitle').textContent=f.symbol+' · Matched fills';
    $('fillSummary').textContent=[f.account,f.action+' '+Math.abs(f.qty)+' shares at '+price(f.price),stamp(f.time)+' ET','Realized P&L '+money(f.pnl)].join(' · ');
    table($('openingRows'),['Opening action','Time (ET)','Matched shares','Fill price'],
      f.openings.map(o=>[o.short?'Sell short':'Buy',stamp(o.time),o.qty,price(o.price)]),'');
    $('fillPending').hidden=!f.pendingSales?.length;
    if(f.pendingSales?.length)table($('fillSaleRows'),['IRA sale account','Sale time (ET)','Matched shares','Pending amount'],
      f.pendingSales.map(s=>[s.account,stamp(s.time),s.qty,money(s.cents)]),'');
    $('fillDialog').showModal();
  };
  return button;
}
export async function showTrades(mode,number=1) {
  const ticket=++tradeRequest;
  const view=$('tradeTabs').dataset.view || 'fills',rounds=view==='rounds',combined=view==='combined';
  const sort=tradeSort[view];
  $('washOnlyLabel').hidden=rounds;
  $('sideLabel').hidden=view!=='fills';$('outcomeLabel').hidden=!rounds;
  $('tradeDay').closest('label').hidden=combined;
  $('dateLabel').textContent=rounds?'Close date (ET)':'Trade date (ET)';
  for(const btn of $('tradeTabs').querySelectorAll('button')){
    btn.classList.toggle('active',btn.dataset.view===view);btn.setAttribute('aria-pressed',String(btn.dataset.view===view));
  }
  const data=await request('trades',mode,undefined,{year:selectedYear,page:number,symbol:$('tradeSymbol').value,side:$('tradeSide').value,date:$('tradeDay').value,
    exact:$('tradeSymbol').dataset.exact || '',outcome:$('tradeOutcome').value,view,
    sort:sort.key,direction:sort.direction,disallowedOnly:!rounds && $('washOnly').checked?'1':'0'});
  if(ticket!==tradeRequest || location.hash!=='#history')return;
  if(selectedYear!=='all' && data.year!==selectedYear){
    $('tradeMetrics').replaceChildren();$('tradeRows').replaceChildren();$('tradePage').textContent='';
    $('prev').disabled=$('next').disabled=true;
    $('tradeCoverage').textContent='Restart the local server to load tax-year reporting.';return;
  }
  page=data.page;
  const v=data.totals;
  if(combined){
    metrics($('tradeMetrics'),[['Symbols',data.count,'Across this profile’s accounts'],['Completed trades',v.trades.toLocaleString(),'Flat to flat within each account'],
      ['Net P&L',money(v.pnl),'Completed trades after fees'],['Wash loss disallowed',money(v.disallowed),'Confirmed on completed trades']]);
    $('tradeCoverage').textContent=(selectedYear==='all'?'All imported dates':selectedYear+' closing dates')+'. P&L and counts cover itemized completed trades. Modeled clearance dates use the latest possible outcome across accounts.';
    table($('tradeRows'),['Symbol','Round trips','Latest round trip (ET)','Net P&L','Wash loss disallowed','Matched sales · tax treatment pending','Outside window'],
      data.rows.map(r=>{
        const name=el('div');name.append(ticker(r.symbol));
        if(r.review){
          const status=el('small',r.partialBefore?'Partial · before '+stamp(r.partialBefore):'Needs review','company');
          status.title=r.review;name.append(status);
        }
        return [name,r.trades,stamp(r.latest),money(r.pnl),money(r.disallowed),money(r.pending),
          r.clearDate?(r.modeledWindow?'By ':'')+displayDate(r.clearDate):r.review && !r.modeledWindow?'Needs review':'No open window'];
      }),'No symbols match this selection.');
  }else if(rounds){
    const duration=ms=>ms<60000?Math.round(ms/1000)+'s':ms<3600000?(ms/60000).toFixed(1)+'m':(ms/3600000).toFixed(1)+'h';
    metrics($('tradeMetrics'),[['Closed trades',data.count,'Flat to flat by account'],['Win rate',data.count?Math.round(v.wins/data.count*100)+'%':'—','Positive net P&L'],
    ['Average duration',data.count?duration(v.duration/data.count):'—','Opening fill to closing fill'],['Net P&L',data.count?money(v.pnl):'—','After recorded fees']]);
    $('tradeCoverage').textContent=(selectedYear==='all'?'':selectedYear+' closing dates · ')+(mode==='sample'?'Sample':'Imported')+' closed long and short positions · Unresolved symbols and open positions excluded';
    table($('tradeRows'),['Symbol','Position','Closed (ET)','Duration','Shares','Avg. entry','Avg. exit','Net P&L','Wash loss disallowed','Fills','Account'],
      data.rows.map(r=>[r.symbol,r.short?'Short':'Long',stamp(r.exit),duration(r.exit-r.entry),r.shares,price(r.short?r.sell:r.buy),price(r.short?r.buy:r.sell),
        el('span',money(r.pnl),r.pnl<0?'negative':r.pnl>0?'positive':''),money(r.disallowed),r.fills,r.account]),'No closed round trips match this selection.');
  }else{
  metrics($('tradeMetrics'),[
    ['Executed fills',data.count.toLocaleString(),'In the selected records'],['Shares traded',v.shares.toLocaleString(),'Buys and sells combined'],
    ['Buy / sell fills',v.bought+' / '+v.sold,'Execution count by side'],
    ['Realized P&L',v.resolvedSales?money(v.pnl):'—','Before wash adjustments · '+v.resolvedSales+' closing fills']
  ]);
  $('tradeCoverage').textContent=(selectedYear==='all'?'':selectedYear+' execution dates · ')+(mode==='sample'?'Sample executions':'Imported executions')+' · Times in Eastern'+(v.unresolvedSales?' · '+v.unresolvedSales+' unresolved fills excluded from P&L':'');
  table($('tradeRows'),['Symbol','Trade time (ET)','Wash loss disallowed','Side','Shares','Fill price','Net cash','Realized P&L','Basis adjustment applied','P&L after wash','Account'],
    data.rows.map(f=>{
      const symbol=el('div');symbol.append(el('strong',f.symbol,'ticker'));
      if(f.instrument)symbol.append(el('small',f.partialFill?f.instrument+' · final partial fill':f.instrument,'company'));
      if(f.cashOnly)symbol.append(el('small','Cash Balance','company'));
      if(f.dailyActivity && f.cents==null)symbol.append(el('small','Daily activity · cash pending','company'));
      if(f.autoPaired)symbol.append(el('small','Auto-paired · same second','company'));
      if(f.assumedUse)symbol.append(el('small','Profile assumption · see Settings','company'));
      if(f.reason){const flag=el('small','Needs review','company');flag.title=f.reason;symbol.append(flag);}
      const sideClass='pill '+(f.qty>0?'':'neutral');
      const side=f.openings?.length?fillDetailButton(f,f.action,sideClass):el('span',f.action||(f.qty>0?'Buy':'Sell'),sideClass);
      const time=el('span',stamp(f.time));time.title=['order-start','order-end'].includes(f.assumedUse)?'Time used for the assumed execution date. See Settings for the original order.':f.executionTime!=null && f.time!==f.executionTime?
        'Matched partial fill from cash detail · Execution summary time '+stamp(f.executionTime)+' ET':
        f.postingTime?'Execution time · Cash posted '+stamp(f.postingTime)+' ET':f.cashOnly?'Cash posting time':'Reported trade time';
      let disallowed=f.reason?'Needs review':money(f.wash?.disallowed);
      if(f.wash?.pending){
        const label=(f.wash.disallowed?money(f.wash.disallowed)+' confirmed · ':'')+money(f.wash.pending)+' matched · tax treatment pending';
        disallowed=f.openings?.length?fillDetailButton(f,label,''):label;
      }
      const cash=f.cents==null && f.grossCents!=null?money(f.grossCents)+' gross · fees pending':money(f.cents);
      return [symbol,time,disallowed,side,Math.abs(f.qty),price(f.price),cash,el('span',money(f.pnl),f.pnl<0?'negative':f.pnl>0?'positive':''),
        money(f.wash?.adjustment),
        f.wash?.pending?'Tax treatment pending':money(f.wash?f.pnl-f.wash.adjustment+f.wash.disallowed:null),f.account];
    }), 'No executions match this selection.');
  }
  $('tradeRows').querySelectorAll('th').forEach((th,i)=>{
    const key=sortKeys[view][i],active=sort.key===key;
    const button=el('button',th.textContent+(active?(sort.direction==='asc'?' ↑':' ↓'):''),'sort-column');
    button.type='button';button.dataset.sort=key;
    if(active)th.setAttribute('aria-sort',sort.direction==='asc'?'ascending':'descending');
    th.replaceChildren(button);
  });
  $('tradePage').textContent=data.count.toLocaleString()+(combined?' symbols':rounds?' round trips':' fills')+' · Page '+page+' of '+data.pages;
  $('prev').disabled=page<=1;$('next').disabled=page>=data.pages;
}
export function importLog(history) {
  table($('importLog'),['Statement','Account','Imported (ET)','Stock / ETF executions','Executions reconciled','Earlier cash fills','Symbols'],
    history.imports.map(i=>[i.name,i.accountLabel,stamp(i.at),i.fills,i.reconciled,i.recovered??'—',i.symbols]),'No statements imported into the live workspace yet.');
}
// History links from the scanner describe the complete saved symbol history.
export function useAllHistoryYears(){
  selectedYear='all';
  if(sourceState)syncYearSelectors(sourceState);
}
export function wireRecords(getMode,onImport,onPreviewChange) {
  $('tradeRows').onclick=safe(async e=>{
    const key=e.target.closest('button[data-sort]')?.dataset.sort;
    if(!key)return;
    const sort=tradeSort[$('tradeTabs').dataset.view||'fills'];
    sort.direction=key===sort.key?(sort.direction==='asc'?'desc':'asc'):['symbol','side','account'].includes(key)?'asc':'desc';
    sort.key=key;await showTrades(getMode());
  });
  for(const id of ['analysisYear','historyYear'])$(id).onchange=safe(async e=>{
    selectedYear=e.target.value;basisPage=1;
    if(sourceState)showAnalysis(sourceState);
    if(location.hash==='#history')await showTrades(getMode());
  });
  $('accountTabs').onclick=e=>{if(e.target.dataset.account && sourceState){scope=e.target.dataset.account;basisPage=1;showAnalysis(sourceState);}};
  $('analysisTabs').onclick=e=>{if(e.target.dataset.tab){washTab=e.target.dataset.tab;if(currentAnalysis)renderAnalysis(currentAnalysis);}};
  $('prev').onclick=safe(()=>showTrades(getMode(),page-1));$('next').onclick=safe(()=>showTrades(getMode(),page+1));
  const search=()=>{++tradeRequest;clearTimeout(searchTimer);searchTimer=setTimeout(safe(()=>showTrades(getMode())),130);};
  $('tradeTabs').onclick=safe(async e=>{if(e.target.dataset.view){$('tradeTabs').dataset.view=e.target.dataset.view;await showTrades(getMode());}});
  $('tradeFilter').oninput=e=>{if(e.target.id==='tradeSymbol')delete $('tradeSymbol').dataset.exact;search();};
  $('tradeFilter').onreset=()=>{delete $('tradeSymbol').dataset.exact;search();};$('tradeFilter').onsubmit=e=>e.preventDefault();
  let file=null, preview=null, version=0, committing=false;
  function reset() {
    ++version;preview=null;$('commitBar').hidden=true;onPreviewChange();$('parseStatus').textContent=file?'Ready to parse':'Awaiting file';
    $('parseBody').replaceChildren(el('p','Check fill counts, cash matches and overlapping records here before importing.','hint'));
    $('fileLabel').textContent=file?.name || 'Choose a CSV or drop it here';
    $('parseBtn').disabled=!file;
  }
  function selectFile(f) { file=f??null;$('accountType').value='auto';reset();message(''); }
  $('file').onchange=()=>selectFile($('file').files[0]);
  $('zone').onchange=$('accountType').onchange=reset;
  $('drop').ondragover=e=>{e.preventDefault();$('drop').classList.add('drag');};
  $('drop').ondragleave=()=>$('drop').classList.remove('drag');
  $('drop').ondrop=e=>{e.preventDefault();$('drop').classList.remove('drag');if(!committing)selectFile(e.dataTransfer.files[0]);};
  async function parseFile(){
    reset();const attempt=version;
    if(!file || file.size>25e6)throw Error('Select a CSV of up to 25 MB.');
    $('parseBtn').disabled=true;$('parseStatus').textContent='Parsing…';
    try{
      const payload={name:file.name,zone:$('zone').value,accountType:$('accountType').value,csv:await file.text()};
      const r=await request('preview','live',payload);
      if(attempt!==version)return;
      const out=$('parseBody');
      if(r.conflicts?.length){showConflicts(out,r);$('parseStatus').textContent='Conflicting records';return;}
      if(!r.audit || !r.previewToken)throw Error('Restart Wash Scanner to use the verified import preview.');
      preview={...payload,previewToken:r.previewToken};
      const stats=el('div',null,'stats-list');
      for(const [label,n] of [['New fill records',r.added],['Already recorded',r.existing-r.audit.updated],['Updated with cash and fees',r.audit.updated],['Blocking conflicts',0]]) {
        const cell=el('div');cell.append(el('small',label),el('strong',n));stats.append(cell);
      }
      out.replaceChildren(el('h3','What will change'),stats,el('p',r.account+' · '+r.symbols+' symbols · '+r.executionRows+' execution rows · '+r.cashRows+' cash rows · '+r.skipped+' skipped','hint'));
      if(r.additionalPartialFills)out.append(el('p',r.additionalPartialFills+' of the new fill records itemize partial fills of previously saved executions. Those shares were already counted.','hint'));
      if(r.period)out.append(el('p','Statement period '+displayDate(r.period.start)+' – '+displayDate(r.period.end),'hint'));
      if(r.daily)out.append(el('p','Daily trade activity · Filled Orders. '+(r.awaitingCash?r.awaitingCash+' executions await net cash and fees. Import an overlapping Account Statement with Cash Balance to complete wash-sale calculations.':'All supported executions already have posted cash.'),'hint'));
      if(r.correctedType)out.append(el('p','Importing will correct the saved account type for all trades in this account.','hint'));
      if(r.first)out.append(el('p',stamp(r.first)+' – '+stamp(r.last)+' ET','hint'));
      if(r.posted)out.append(el('p',r.posted.toLocaleString()+' individual cash fills included · '+r.reconciled.toLocaleString()+' executions reconciled','hint'));
      if(r.crossPaired)out.append(el('p',r.crossPaired.toLocaleString()+' executions paired using saved records from another export.','hint'));
      if(r.unsupportedCash)out.append(el('p',r.unsupportedCash+' cash trade descriptions could not be classified.','hint'));
      if(r.earlierCash)out.append(el('p',r.earlierCash.toLocaleString()+' cash trade postings precede the first execution in this file. Import shorter TOS date ranges to cover the earlier trades.','hint'));
      showAudit(out,r);
      const issues=r.issues.filter(i=>!i.reason.startsWith('Daily trade activity'));
      if(issues.length){out.append(el('h3','Analysis flags'));for(const i of issues)out.append(el('p',i.symbol+' · '+i.reason,'hint'));}
      if(r.sample.length){out.append(el('h3','Latest parsed fills'));const wrap=el('div',null,'table-wrap');out.append(wrap);
        table(wrap,['Symbol','Side','Shares','Price',r.daily?'Gross amount':'Net cash'],r.sample.map(f=>[f.symbol,f.action??(f.qty>0?'Buy':'Sell'),Math.abs(f.qty),price(f.price),money(r.daily?f.grossCents:f.cents)]),'');}
      $('parseStatus').textContent=issues.length || r.audit.pairs.some(p=>p.uncertain) || r.audit.cash.some(c=>c.variance || c.unmatched)?'Review flagged symbols':'Ready to import';
      $('commitBar').hidden=false;onPreviewChange();
    }catch(err){if(attempt===version){$('parseStatus').textContent='Parsing failed';$('parseBody').replaceChildren(el('p',err.message,'negative'));}}
    finally{if(attempt===version)$('parseBtn').disabled=false;}
  }
  $('importForm').onsubmit=safe(async e=>{e.preventDefault();if(!committing)await parseFile();});
  $('importBtn').onclick=safe(async()=>{
    if(!preview || committing)return;
    committing=true;const payload=preview;
    for(const id of ['parseBtn','importBtn','zone','accountType','file','mode','profile'])$(id).disabled=true;
    try{
      const state=await request('import','live',payload);
      file=null;$('file').value='';reset();$('parseStatus').textContent='Imported';
      $('parseBody').replaceChildren(el('p',payload.name+' is in your live ledger.','hint'));
      await onImport(state);message('Imported '+payload.name+'. Wash-sale analysis and trade history are updated.');
    }catch(e){
      if(e.code!=='preview_changed')throw e;
      message('The saved records changed. Review the refreshed preview before importing.');
      await parseFile();
    }finally{committing=false;for(const id of ['importBtn','zone','accountType','file','mode','profile'])$(id).disabled=false;$('parseBtn').disabled=!file;}
  });
  reset();
}
