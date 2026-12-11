import {$,el,money,price,request,safe,stamp,table,ticker,message,profile,profileName,preference,scanQuoteCounts,symbolLossHistory,symbolText,wireWatchlists} from './ui.js';
import {showAnalysis,showTrades,importLog,useAllHistoryYears,wireRecords} from './records.js';
import {initRanges,rangeValues,showRanges} from './scan-ranges.js';
import {amountText,clearingDates} from './calendar.js';

const themeKey = 'wash.' + profile + '.theme';
function applyTheme(value) {
  const theme = value === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  $('theme').value = theme;
}
function restoreTheme() {
  applyTheme(localStorage.getItem(themeKey));
}
restoreTheme();
$('theme').addEventListener('change', event => {
  applyTheme(event.target.value);
  localStorage.setItem(themeKey, event.target.value);
});
window.addEventListener('storage', event => {
  if (event.storageArea === localStorage && (event.key === themeKey || event.key === null)) restoreTheme();
});
window.addEventListener('pageshow', restoreTheme);

const pages={scanner:'Symbol scanner',analysis:'Wash-sale analysis',history:'Trade history',import:'Statement import'};
let mode=new URLSearchParams(location.search).get('mode') || preference('mode') || 'live';
if(mode!=='live')mode='sample';
let state, busy=false, dirty=false, watchTab='matches', modeVersion=0;
let scanController;
const refreshLists=wireWatchlists(()=>mode,currentResult);
const pendingKey=target=>'wash.'+profile+'.'+target+'.pendingCriteria';
const saveTimers={},saveQueues={};
function saveRanges(target){
  clearTimeout(saveTimers[target]);
  const save=async()=>{
    const key=pendingKey(target),pending=localStorage.getItem(key);
    if(!pending)return;
    try{
      const updated=await request('criteria',target,JSON.parse(pending));
      if(localStorage.getItem(key)!==pending)return;
      localStorage.removeItem(key);
      if(target===mode && state && $('filters').checkValidity() && JSON.stringify(rangeValues())===pending){
        if(target==='live' && state.broker.revision===updated.previousRevision)state.broker.revision=updated.revision;
        state.filters=updated.filters;state.result=updated.result;dirty=false;
        $('criteriaStatus').textContent='Criteria saved';renderScanner();
      }
    }catch(e){if(mode===target)$('criteriaStatus').textContent='Saved in this browser. Workspace save failed. '+e.message;}
  };
  return saveQueues[target]=(saveQueues[target] || Promise.resolve()).then(save);
}
initRanges(()=>{
  if(!state || busy)return;
  dirty=true;renderScanner();
  if(!$('filters').checkValidity()){
    $('criteriaStatus').textContent='Check your scan criteria.';return;
  }
  const target=mode;
  localStorage.setItem(pendingKey(target),JSON.stringify(rangeValues()));
  $('criteriaStatus').textContent='Saving criteria…';
  clearTimeout(saveTimers[target]);saveTimers[target]=setTimeout(()=>saveRanges(target),250);
});
let updatingSkip=false;
const route=()=>Object.hasOwn(pages,location.hash.slice(1)) ? location.hash.slice(1) : 'scanner';
const guideKey='wash.'+profile+'.tutorial';
const existingWorkspace=preference('mode')!==null;
const explicitEntry=route()!=='scanner' || new URLSearchParams(location.search).has('mode');
let guideStep=sessionStorage.getItem(guideKey);
function setGuideStep(step) {
  guideStep=step;
  if(step)sessionStorage.setItem(guideKey,step);
  else sessionStorage.removeItem(guideKey);
  renderGuide();
}
function renderGuide() {
  const importing=guideStep==='import' && mode==='live' && route()==='import';
  const scanning=route()==='scanner' && (guideStep==='sample' && mode==='sample' || guideStep==='live' && mode==='live');
  $('tutorialStep').hidden=!importing && !scanning;
  if($('tutorialStep').hidden)return;
  let title, text;
  if(importing && $('commitBar').hidden){
    title='1 of 3 · Parse your statement';
    text='Export a thinkorswim Account Statement with Account Trade History and Cash Balance. Choose the CSV below, verify the account type and time zone, then select Parse CSV.';
  }else if(importing){
    title='2 of 3 · Review and save';
    text='Check the new and overlapping fills, share pairing, cash and fees. Review any exceptions, then use the import button to save the statement to this profile.';
  }else{
    title=guideStep==='sample'?'Try a sample scan':'3 of 3 · Run your live scan';
    const connection=state?.connected?'':'Connect TradeStation using the button at the top for live quotes. ';
    text=(guideStep==='sample'?'The fills and quotes are fictional. ':connection)+'Choose your symbol group and spread, price and volume ranges, then select Scan watchlist.';
  }
  $('tutorialTitle').textContent=title;
  $('tutorialText').textContent=text;
}
function setMode(value) {
  resetCheck();
  mode=value;$('mode').value=value;localStorage.setItem('wash.'+profile+'.mode',value);
  refreshLists();
  window.history.replaceState(null,'',location.pathname+'?profile='+profile+location.hash);
}
let checkRequest,checkedVersion,checkExpiry;
function resetCheck(){
  checkRequest?.abort();
  checkRequest=null;checkedVersion=null;
  clearTimeout(checkExpiry);
  $('checkResult').replaceChildren();
  $('checkButton').textContent='Check symbol';
  $('checkButton').disabled=!state || busy || updatingSkip;
}
function showCheck(data){
  const result=$('checkResult');
  const active=data.status==='active',review=data.status==='review';
  result.dataset.status=active?'hold':review?'unknown':'pass';
  const label=active?(data.modeled && data.minRiskCents===0?'Possible window':'Active window'):review?'Needs review':'No active window';
  const title=(mode==='sample'?'Sample · ':'')+data.symbol+' · '+label;
  const details=[];
  if(active){
    const amount=cents=>cents>0 && cents<1?'<$0.01':money(cents);
    const low=amount(data.minRiskCents),high=amount(data.riskCents);
    details.push((low===high?high:low+'–'+high)+' at risk');
    if(data.buyClearDate)details.push('Buy clears '+data.buyClearDate);
    if(data.sellClearDate)details.push('Sell clears '+data.sellClearDate);
    if(data.buyClearDate && data.sellClearDate)details.push('Round trip clears '+data.clearDate);
  }else if(!review){
    details.push('$0.00 at risk');
  }
  if(data.reason)details.push(data.reason);
  result.replaceChildren(el('strong',title),el('span',details.join(' · ')));
  const prior=el('p',data.fills?'Previously traded':'No recorded trades for this ticker. Verify the symbol.');
  result.append(prior);
  const historyText=symbolLossHistory(state.history,data.symbol);
  if(historyText)result.append(el('p',historyText));
  if(!active && !review && data.fills)result.append(el('p','No unmatched loss remains in the saved records.','hint'));
  if(active)result.append(el('p',(data.modeled?'Latest modeled dates':'Dates')+' in ET assuming no new trades.','hint'));
  if(data.warning)result.append(el('p',data.warning));
  if(mode==='live' && state.history.sources?.length){
    const sources=state.history.sources.map(s=>s.label+' '+(s.through||'unknown'));
    result.append(el('p','Records through '+sources.join(' · ')+'. Later unrecorded trades can change this result.','hint'));
  }
  if(data.fills){
    const link=ticker(data.symbol);
    link.textContent='View '+data.symbol+' executions';
    link.addEventListener('click',useAllHistoryYears,{capture:true});
    result.append(link);
    // A missing date must never hide the window or change its verdict.
    request('trades',mode,undefined,{symbol:data.symbol,exact:'1',sort:'time',direction:'desc'})
      .then(({rows})=>{
        const fill=rows[0];
        if(prior.isConnected && fill?.symbol===data.symbol)
          prior.textContent='Previously traded · Last execution '+stamp(fill.time)+' ET';
      }).catch(()=>{});
  }
}
$('checkTicker').oninput=resetCheck;
$('checkForm').onsubmit=async event=>{
  event.preventDefault();
  resetCheck();
  if(!state || busy || updatingSkip)return;
  const input=$('checkTicker'),target=mode,controller=checkRequest=new AbortController();
  input.value=input.value.trim().toUpperCase();
  $('checkButton').disabled=true;$('checkButton').textContent='Checking…';
  try{
    const data=await request('checksymbol',target,{symbol:input.value},{},controller.signal);
    if(controller.signal.aborted)return;
    if(!data.status)throw Error('Restart Wash Scanner to load the wash-sale window check.');
    if(state.history.version!==data.version || marketDay.format(state.history.asOf)!==data.day){
      const fresh=await request('state',target,undefined,{},controller.signal);
      if(controller.signal.aborted)return;
      await updateWindowView(fresh);
      if(controller.signal.aborted)return;
    }
    if(state.history.version!==data.version || data.day!==marketDay.format(Date.now())){
      $('checkResult').textContent='Records changed. Check again.';return;
    }
    input.value=data.symbol;
    checkedVersion=data.version;
    showCheck(data);
    if(target==='live'){
      checkExpiry=setTimeout(()=>{resetCheck();$('checkResult').textContent='Check again to include any new trades.';},60000);
    }
  }catch(error){
    if(!controller.signal.aborted)$('checkResult').textContent=error.message;
  }finally{
    if(checkRequest===controller){
      checkRequest=null;$('checkButton').disabled=busy || updatingSkip;$('checkButton').textContent='Check symbol';
    }
  }
};
function renderScanner() {
  if (!state) return;
  if(busy || (checkedVersion && checkedVersion!==state.history.version))resetCheck();
  $('checkButton').disabled=!!checkRequest || busy || updatingSkip;
  $('avgVolumeEnabled').disabled=busy || state.filters.avgVolumeEnabled===undefined;
  const h=state.history,r=dirty || busy || state.filters.universe!==$('universe').value ? null : state.result;
  const roth=$('universe').value==='roth';
  const roundTrips=roth?clearingDates([...h.open,...(h.modeledWindows??[])]):new Map();
  const windowCount=[...roundTrips.values()].reduce((sum,group)=>sum+group.symbols.length,0);
  $('rothWindows').hidden=!roth;
  if(!roth && watchTab==='rothWindows')watchTab='matches';
  $('fillStatus').textContent=mode==='sample'?'Fictional fills and quotes':'Latest fill · '+stamp(h.last)+' ET';
  for(const [id,count] of [['mScanned',r?.checked],['mWithin',r?.rows.length],['mRange',r && r.rows.length+r.withheld.length],['mHeld',r?.withheld.length]])
    $(id).textContent=count==null?'—':count.toLocaleString();
  if(!busy)$('subtitle').textContent=r?(mode==='sample'?'Sample scan':'Quote sweep')+' · '+stamp(r.received)+' ET':'Symbols within your scan criteria';
  $('saveWatchlist').disabled=$('copy').disabled=$('export').disabled=!r?.rows.length;
  $('saveWatchlist').title='Save the matching symbols';
  for(const [id,label,count] of [['matches','Matches',r?.rows.length],['held','Held out',r?.withheld.length],['rothWindows','Roth round-trip windows',windowCount]]) {
    const active=id===watchTab;
    $(id).classList.toggle('active',active);$(id).setAttribute('aria-pressed',String(active));
    $(id).textContent=label+(count==null?'':' ('+count+')');
  }
  const held=watchTab==='held';
  let hint=held?'No symbols held out within these ranges.':'No eligible symbols within these ranges.';
  if(!r)hint=busy?'Scanning the stock universe…':dirty?'Scan to apply your updated criteria.':h.count?'Connect market data and run a scan.':'Import a TOS statement and connect market data to build a live watchlist.';
  if(!r && !busy && h.count && state.filters.avgVolumeEnabled)hint='Run a new scan to load average daily volume for these ranges.';
  if(watchTab==='rothWindows'){
    const windowRows=[];
    for(const date of [...roundTrips.keys()].sort()){
      for(const {symbol,windows} of roundTrips.get(date).symbols){
        const modeled=windows.find(w=>w.modeled);
        if(modeled){
          windowRows.push([ticker(symbol),'By '+date,modeled.buyClearDate,modeled.sellClearDate,'Modeled',amountText(modeled.cents,modeled.maxCents)]);
          continue;
        }
        const buy=windows.find(w=>!w.short),sell=windows.find(w=>w.short);
        windowRows.push([ticker(symbol),date,buy?.clearDate,sell?.clearDate,(buy?.shares??0)+(sell?.shares??0),money((buy?.cents??0)+(sell?.cents??0))]);
      }
    }
    table($('resultBody'),['Symbol','Round trip clears (ET)','Buy clears','Sell clears','Unmatched shares','Taxable loss at risk'],windowRows,
      h.hasTaxableFills?'No open Roth round-trip windows in resolved trades.':'Import taxable trade records to see Roth round-trip windows.');
  }else if(held) {
    table($('resultBody'),['Symbol','Reason',...(roth?['Round trip clears (ET)']:[])],(r?.withheld || []).map(q=>[
      ticker(q.symbol),el('span',q.reason,'reason'),...(roth?[q.roundTripClearDate??'—']:[])]),hint);
  }else{
    const risk=state.filters.universe==='risk';
    const avg=state.filters.avgVolumeEnabled;
    table($('resultBody'),['Symbol','Spread','Last price','Volume',...(avg?['Avg daily vol.']:[]),'Quote (ET)',...(risk?['Max loss at risk']:[]),''],(r?.rows||[]).map(q=>[
      el('strong',q.symbol,'ticker'),price(q.spread),price(q.price),q.volume.toLocaleString(),
      ...(avg?[q.avgVolume.toLocaleString()]:[]),
      new Date(q.received).toLocaleTimeString('en-US',{timeZone:'America/New_York',hour12:false}),
      ...(risk?[q.riskCents>0 && q.riskCents<1?'<$0.01':price(q.riskCents/100)]:[]),skipButton(q.symbol,true)
    ]),hint);
  }
  const notes={new:'New symbols have no trades in the imported records.',noLoss:'Returning symbols must be flat across accounts with no loss on any closed taxable lot after fees and basis adjustments.',risk:'Returning symbols must be flat. The limit applies to unmatched losses in the symbol’s open buy and short-loss windows across imported accounts.'};
  const rothNote=!h.hasTaxableFills?'Import your regular account statement or sync taxable TradeStation fills to check Roth round trips.':
    watchTab==='rothWindows'?'Each symbol clears on the first calendar day outside both windows across your imported accounts. Dates assume no new trades. Other scanner exclusions can still apply.':
    'Roth mode holds out symbols if either buying or selling could match a taxable loss. Round-trip dates assume no new trades.';
  $('resultNote').textContent=(mode==='sample'?'Fictional sample data. ':'')+(roth?rothNote:notes[state.filters.universe]||notes.new)+' Use Skip after a loss before the next import or sync.';
  if(r?.missingAvgVolume)$('resultNote').textContent+=' '+r.missingAvgVolume+' symbols excluded for incomplete daily volume history.';
  if(r?.missingQuotes)$('resultNote').textContent+=' TradeStation did not return quotes for '+r.missingQuotes+' symbols.';
  if(mode==='live' && (roth || state.filters.universe!=='new') && h.sources?.length)
    $('resultNote').textContent+=' Data through '+h.sources.map(s=>s.label+' '+(s.through||'unknown')).join(' · ')+'.';
  const skipped=state.filters.exclude.split(', ').filter(Boolean);
  $('skipCount').textContent='('+skipped.length+')';
  $('skippedSymbols').replaceChildren(...skipped.map(symbol=>skipButton(symbol,false)));
}
function skipButton(symbol,skip) {
  const button=el('button',skip?'Skip':'Remove '+symbol,'outline');
  button.type='button';button.setAttribute('aria-label',(skip?'Skip ':'Remove skip for ')+symbol);
  button.disabled=updatingSkip || busy;
  button.onclick=safe(()=>setSkip(symbol,skip));
  return button;
}
async function setSkip(symbol,skip) {
  if(updatingSkip || busy)return;
  updatingSkip=true;
  resetCheck();
  const target=mode;
  try{
    const data=await request('skip',target,{symbol,skip});
    if(target!==mode)return;
    state=data;$('skipSymbol').value='';
    message(skip?symbol+' is on your skip list.':symbol+' removed from your skip list.');
  }finally{updatingSkip=false;renderScanner();}
}
$('skipForm').onsubmit=safe(async e=>{
  e.preventDefault();await setSkip($('skipSymbol').value.trim().toUpperCase(),true);
});
function apply(data) {
  state=data;dirty=false;
  const assumptions=data.history.assumptions??[];
  $('assumptionsPanel').hidden=!assumptions.length;
  $('assumptionRows').replaceChildren(...assumptions.map(note=>{
    const details=el('details');
    details.append(el('summary',note.symbol+' · '+(note.active?'Applied':'Source changed — review')),el('p',note.description));
    const wrap=el('div',null,'table-wrap');
    table(wrap,['Account','Order placed (ET)','Reported time (ET)','Shares','Price','Broker effect'],
      note.entries.map(f=>[f.account,stamp(f.brokerOpened),stamp(f.time),f.qty,price(f.price),f.opening==null?'Unspecified':f.opening?'Open':'Close']),'');
    details.append(wrap);
    return details;
  }));
  const pending=localStorage.getItem(pendingKey(mode));
  showRanges(pending?{...state.filters,...JSON.parse(pending)}:state.filters);
  $('criteriaStatus').textContent=pending?'Saving ranges…':'';
  if(pending){dirty=true;void saveRanges(mode);}
  $('run').disabled=false;
  $('refreshWindows').disabled=refreshing || busy;
  renderScanner();showAnalysis(state);
  renderConnection(state.connected);
  renderCredentials(state);
  renderBroker(state.broker);
}
function renderConnection(connected){
  renderGuide();
  const status=$('sessionStatus');
  status.hidden=!connected;
  $('quickConnect').hidden=connected;
  status.textContent='TradeStation · '+(connected?'Connected':'Signed out');
  status.classList.toggle('connected',connected);
  $('connectStatus').textContent=connected?'TradeStation market data is connected.':state.hasKeys?'A client key is available. Connect to start a live session.':'Connect TradeStation for live bid and ask quotes.';
  $('connectForm').hidden=connected;
}
function renderCredentials(data){
  $('credentialStatus').textContent=data.remembered?'Credentials saved for '+profileName()+'. Connect will use them automatically.':
    data.savedKeyLocked?'Windows could not unlock the previous credentials. Enter both values and save them for this Windows login.':
    data.hasKeys?'Credentials are available to connect. You can save them for '+profileName()+'.':
    'Save the client ID and secret for '+profileName()+' on this Windows account.';
  $('forget').hidden=!data.remembered;
}
function enteredCredentials(){
  return {id:$('client').value.trim(),secret:$('secret').value.trim()};
}
function clearCredentialFields(){
  $('client').value='';$('secret').value='';
}
$('credentialForm').onsubmit=async e=>{
  e.preventDefault();
  $('saveCredentials').disabled=$('connectBtn').disabled=$('forget').disabled=true;
  $('dialogError').textContent='';
  try{
    const status=await request('savecredentials',mode,enteredCredentials());
    clearCredentialFields();
    if(state)Object.assign(state,status);
    renderCredentials(status);
  }catch(e){$('dialogError').textContent=e.message;}
  finally{$('saveCredentials').disabled=$('connectBtn').disabled=$('forget').disabled=false;}
};
let syncing=false;
function renderBroker(broker){
  if(!broker)return;
  const live=mode==='live',linked=broker.linked;
  $('brokerStatus').textContent=!live?'Switch to Live market to sync brokerage records for '+profileName()+'.':linked?
    broker.registration+' · Last sync '+stamp(broker.checkedAt)+' ET · History requested from '+broker.since+
    ' · '+broker.review+' review items · '+broker.unsupported+' non-stock orders excluded. '+
    (broker.error?'Sync failed: '+broker.error:broker.busy?'Syncing…':state.connected?'Auto-sync every 5 minutes while connected.':'Reconnect to resume auto-sync.'):
    broker.access?'Connected. Choose a USD equity account to import its filled stock orders into '+profileName()+'’s ledger.':
    'Connect with Read brokerage records enabled to import filled stock orders into '+profileName()+'’s ledger.';
  if(live && state.connected && !broker.access)$('brokerStatus').textContent='Disconnect and reconnect with brokerage records enabled to sync orders.';
  if(live && broker.needsFeeBackfill)$('brokerStatus').textContent+=' The next full sync will update routing fees on available historical orders.';
  $('brokerSetup').hidden=live && broker.access;
  $('brokerSetup').textContent=!live?'Switch to Live market':state.connected?'Manage connection':'Connect TradeStation';
  $('loadAccounts').hidden=!live || !broker.access;
  $('loadAccounts').textContent=linked?'Review account registration':'Choose brokerage account';
  $('syncNow').hidden=!live || !broker.access || !linked;
  if(!live || !broker.access)$('brokerForm').hidden=true;
}
$('loadAccounts').onclick=async()=>{
  $('brokerError').textContent='';$('loadAccounts').disabled=true;
  try{
    const accounts=await request('brokeraccounts','live');
    if(!accounts.length)throw Error('No supported USD equity accounts were returned.');
    if(mode!=='live' || !state.broker.access)return;
    $('brokerAccount').replaceChildren(new Option('Select account',''),...accounts.map(a=>new Option(a.label,a.key)));
    if(state.broker.linked)$('brokerAccount').value=state.broker.accountKey;
    $('brokerType').value=state.broker.registration || '';$('brokerForm').hidden=false;$('brokerAccount').focus();
  }catch(e){$('brokerError').textContent=e.message;}finally{$('loadAccounts').disabled=false;}
};
async function syncRecords(payload){
  if(syncing)return;
  syncing=true;$('brokerError').textContent='';$('brokerStatus').textContent='Retrieving brokerage orders…';
  const controls=[$('loadAccounts'),$('syncNow'),...$('brokerForm').elements];
  for(const control of controls)control.disabled=true;
  try{const data=await request('brokersync','live',payload);$('brokerForm').hidden=true;setMode('live');apply(data);await navigate();}
  catch(e){$('brokerError').textContent=e.message;renderBroker(state.broker);}
  finally{syncing=false;for(const control of controls)control.disabled=false;}
}
$('brokerForm').onsubmit=e=>{e.preventDefault();void syncRecords({account:$('brokerAccount').value,registration:$('brokerType').value});};
$('syncNow').onclick=()=>syncRecords({});
const marketDay=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York'});
let refreshing=false;
async function updateWindowView(fresh){
  if(dirty){
    // A date change must not discard a range the user is still editing.
    state.history=fresh.history;state.broker=fresh.broker;
    if(JSON.stringify(state.filters)===JSON.stringify(fresh.filters))state.result=fresh.result;
    renderScanner();showAnalysis(state);
  }else apply(fresh);
  await navigate();
}
$('refreshWindows').onclick=safe(async()=>{
  if(!state || refreshing || busy)return;
  const snapshot=state,target=mode,version=modeVersion;
  refreshing=true;$('refreshWindows').disabled=true;
  try{
    const fresh=await request('refresh',target,{});
    if(state!==snapshot || modeVersion!==version || target!==mode || busy)return;
    await updateWindowView(fresh);
    message('Wash-sale windows refreshed from saved trades for '+marketDay.format(fresh.history.asOf)+' (Eastern).');
  }finally{refreshing=false;$('refreshWindows').disabled=busy;}
});
let checkingSession=false;
async function checkSession(){
  if(checkingSession || document.hidden || !state || busy || syncing || refreshing)return;
  checkingSession=true;
  try{
    const snapshot=state,target=mode;
    const newDay=marketDay.format(snapshot.history.asOf)!==marketDay.format(Date.now());
    const b=await request('syncstatus','live');
    // Older running servers only expose market-data-only sessions in state.
    const connected=b.connected??(b.access || (await request('state','sample')).connected);
    if(state!==snapshot || mode!==target)return;
    const changed=b.revision!==snapshot.broker.revision || b.syncedAt!==snapshot.broker.syncedAt || b.checkedAt!==snapshot.broker.checkedAt;
    if(mode==='live' && (newDay || connected!==snapshot.connected))resetCheck();
    snapshot.connected=connected;
    renderConnection(connected);
    renderBroker(b);
    if(mode==='live' && (newDay || changed)){
      const fresh=await request('state','live');
      if(state===snapshot && mode==='live' && !busy && !refreshing)await updateWindowView(fresh);
    }else snapshot.broker=b;
  }catch{
    $('sessionStatus').hidden=false;
    $('quickConnect').hidden=true;
    $('sessionStatus').textContent='TradeStation · Status unavailable';
    $('sessionStatus').classList.remove('connected');
  }finally{checkingSession=false;}
}
setInterval(checkSession,30000);
document.addEventListener('visibilitychange',checkSession);
function renderPageTitle(title) {
  $('breadcrumb').textContent=profileName()+'  /  '+title;document.title=profileName()+' · '+title+' · Wash Scanner';
}
async function navigate() {
  const current=route();
  renderGuide();
  for(const [key,title] of Object.entries(pages)){
    const active=current===key;$(key).hidden=!active;
    const link=document.querySelector('nav a[href="#'+key+'"]');
    if(active){link.setAttribute('aria-current','page');renderPageTitle(title);}
    else link.removeAttribute('aria-current');
  }
  if(!state)return;
  if(current==='history')await showTrades(mode);
  if(current==='analysis')showAnalysis(state);
  if(current==='import')importLog(mode==='live'?state.history:(await request('state','live')).history);
}
const returnKey='wash.'+profile+'.returnToImport';
const savedRoute=sessionStorage.getItem(returnKey);
const returnRoute=savedRoute==='1'?'import':savedRoute;
if(!location.hash && new URLSearchParams(location.search).get('mode')==='live' && Object.hasOwn(pages,returnRoute)){
  window.history.replaceState(null,'',location.pathname+location.search+'#'+returnRoute);
}
sessionStorage.removeItem(returnKey);
setMode(mode);
localStorage.setItem('wash.profile',profile);
$('profile').value=profile;
$('profile').onchange=()=>{
  location.assign(location.pathname+'?profile='+$('profile').value+location.hash);
};
window.addEventListener('pageshow',()=>{$('profile').value=profile;});

async function changeMode(target){
  const ticket=++modeVersion;
  let next;
  try {next=await request('state',target);}catch(e){if(ticket===modeVersion)$('mode').value=mode;throw e;}
  if(ticket!==modeVersion)return false;
  setMode(target);watchTab='matches';message('');apply(next);await navigate();
  return true;
}
$('mode').onchange=safe(async()=>{
  if($('sourceDialog').open)$('sourceDialog').close();
  if(await changeMode($('mode').value))setGuideStep(null);
});
const welcome=$('welcomeGuide');
function openGuide(){
  $('guideError').textContent='';
  welcome.showModal();
}
function dismissGuide(){
  localStorage.setItem(guideKey,'seen');
  setGuideStep(null);
  welcome.close();
}
$('skipWelcome').onclick=dismissGuide;
welcome.oncancel=event=>{event.preventDefault();dismissGuide();};
$('skipStep').onclick=()=>setGuideStep(null);
$('replayGuide').onclick=()=>{$('sourceDialog').close();openGuide();};
async function startGuide(target){
  const controls=welcome.querySelectorAll('button');
  for(const button of controls)button.disabled=true;
  try{
    if(target!==mode && !await changeMode(target))return;
    if(!welcome.open)return;
    localStorage.setItem(guideKey,'seen');
    const sample=target==='sample';
    setGuideStep(sample?'sample':'import');
    location.hash=sample?'scanner':'import';
    await navigate();
    welcome.close();
    $('tutorialTitle').focus();
  }catch(error){$('guideError').textContent=error.message;}
  finally{for(const button of controls)button.disabled=false;}
}
$('guideSample').onclick=()=>startGuide('sample');
$('guideImport').onclick=()=>startGuide('live');
for(const tab of ['matches','held','rothWindows'])$(tab).onclick=()=>{watchTab=tab;renderScanner();};
$('filters').onsubmit=safe(async event=>{
  event.preventDefault();
  if(busy){scanController?.abort();return;}
  const controller=scanController=new AbortController();
  const payload=rangeValues();
  message('');busy=true;dirty=true;watchTab='matches';renderScanner();
  $('run').toggleAttribute('data-scanning',true);
  $('quoteProgress').removeAttribute('value');
  $('scanPercent').textContent='';
  $('subtitle').textContent='Preparing scan…';
  $('scanProgress').hidden=false;
  $('resultBody').setAttribute('aria-busy','true');
  for(const box of $('filters').querySelectorAll('fieldset'))box.disabled=true;
  for(const id of ['mode','profile','importBtn','refreshWindows'])$(id).disabled=true;
  $('run').textContent=mode==='live'?'Stop scan':'Scanning…';
  let polling=false;
  const timer=mode==='live'?setInterval(async()=>{
    if(polling)return;
    polling=true;
    try{
      const {message}=await request('progress',mode,undefined,{},controller.signal);
      if(scanController!==controller || controller.signal.aborted || !message)return;
      $('subtitle').textContent=message;
      const counts=scanQuoteCounts(message);
      if(counts){
        $('quoteProgress').max=counts.total;
        $('quoteProgress').value=counts.checked;
        $('scanPercent').textContent=Math.floor(100*counts.checked/counts.total)+'%';
      }
    }catch{}finally{polling=false;}
  },1000):null;
  try{
    await saveRanges(mode);
    controller.signal.throwIfAborted();
    apply(await request('scan',mode,payload,{},controller.signal));
    if(guideStep===mode){
      setGuideStep(null);
      message('Scan complete. Matches shows eligible symbols. Held out explains which symbols were excluded. You can save or copy the matches.');
    }
  }catch(error){
    dirty=!!localStorage.getItem(pendingKey(mode));
    if(!controller.signal.aborted){state.result=null;throw error;}
    message('Scan stopped.');
  }finally{
    clearInterval(timer);busy=false;scanController=null;$('run').textContent='Scan watchlist';
    $('run').removeAttribute('data-scanning');
    $('scanProgress').hidden=true;
    $('resultBody').removeAttribute('aria-busy');
    for(const box of $('filters').querySelectorAll('fieldset'))box.disabled=false;
    for(const id of ['mode','profile','importBtn'])$(id).disabled=false;
    $('refreshWindows').disabled=refreshing;
    renderScanner();
  }
});
async function currentResult(){
  const snapshot=state,target=mode;
  if(!snapshot || dirty || busy)return null;
  if(target==='live'){
    const status=await request('syncstatus',target);
    if(snapshot!==state || target!==mode || dirty || busy)return null;
    if(status.revision!==snapshot.broker.revision || marketDay.format(snapshot.history.asOf)!==marketDay.format(Date.now())){
      const fresh=await request('state',target);
      if(snapshot===state && target===mode && !busy)await updateWindowView(fresh);
      message('Your watchlist changed. Review the updated matches and try again.');
      return null;
    }
  }
  return state.result;
}
$('copy').onclick=safe(async()=>{
  const r=await currentResult();
  if(!r?.rows.length)return;
  const symbols=r.rows.map(q=>q.symbol);
  await navigator.clipboard.writeText(symbolText(symbols));
  message('Copied '+symbols.length+' symbols.');
});
$('export').onclick=safe(async()=>{
  const r=await currentResult();
  if(!r?.rows.length)return;
  const risk=state.filters.universe==='risk';
  const avg=state.filters.avgVolumeEnabled;
  const rows=[['Source','Symbol','Bid','Ask','Spread USD','Last price USD','Volume shares',...(avg?['Average daily volume (20 sessions)']:[]),'Quote received UTC','Latest fill UTC',...(risk?['Maximum current risk USD']:[])],
    ...r.rows.map(q=>[mode,q.symbol,q.bid,q.ask,q.spread,q.price,q.volume,...(avg?[q.avgVolume]:[]),new Date(q.received).toISOString(),state.history.last?new Date(state.history.last).toISOString():'',
      ...(risk?[q.riskCents/100]:[])])];
  const url=URL.createObjectURL(new Blob([rows.map(row=>row.join(',')).join('\r\n')],{type:'text/csv'}));
  const a=el('a');a.href=url;a.download='wash-watchlist-'+profile+'-'+mode+'-'+new Date(r.received).toISOString().slice(0,10)+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
});
$('appCallback').textContent='http://localhost:'+location.port+' · requires registration';
const callbackPreference=preference('callbackPort');
if([...$('callbackPort').options].some(o=>o.value===callbackPreference))$('callbackPort').value=callbackPreference;
let clearSummary=null;
function renderClearSummary(summary) {
  $('clearTitle').textContent='Clear '+profileName()+'’s trading records?';
  $('clearSummary').textContent=summary.fills.toLocaleString()+' fills across '+summary.accounts.length+' accounts in '+profileName()+'’s live ledger. '+summary.accounts.join(' / ');
  $('confirmClear').textContent='Clear '+profileName()+'’s records';
}
function renderProfileSettings() {
  for (const form of $('profileNames').querySelectorAll('form')) {
    const id=form.dataset.profile, input=form.elements.displayName;
    const editing=$('sourceDialog').open && input.value!==input.defaultValue;
    input.defaultValue=profileName(id);
    if (!editing) input.value=input.defaultValue;
    form.querySelector('.current-profile').hidden=id!==profile;
  }
  $('clearHelp').textContent=mode==='live'?'Remove imported and synced records from '+profileName()+'’s live ledger.':'Switch to Live market to manage '+profileName()+'’s trading records.';
  $('reviewClear').textContent='Clear '+profileName()+'’s records…';
}
function renderProfileNames() {
  for (const option of $('profile').options) option.textContent=profileName(option.value);
  renderProfileSettings();
  renderPageTitle(pages[route()]);
  $('importBtn').textContent='Import into '+profileName()+'’s live ledger';
  $('importOwner').textContent='Sync TradeStation orders or import a thinkorswim CSV into '+profileName()+'’s live ledger.';
  if (state) {
    renderCredentials(state);
    if (!syncing) renderBroker(state.broker);
  }
  if (clearSummary) renderClearSummary(clearSummary);
  refreshLists();
}
$('profileNames').onsubmit=event=>{
  event.preventDefault();
  const form=event.target, id=form.dataset.profile, input=form.elements.displayName;
  const name=input.value.trim();
  const other=id==='marc'?'joe':'marc';
  if (!name || name.toLowerCase()===profileName(other).toLowerCase()) {
    $('nameStatus').textContent=name?'Choose a different name for each profile.':'Enter a profile name.';
    input.focus();
    return;
  }
  try {
    localStorage.setItem('wash.'+id+'.displayName',name);
  } catch {
    $('nameStatus').textContent='Could not save the profile name in this browser.';
    return;
  }
  input.defaultValue=input.value=name;
  renderProfileNames();
  $('nameStatus').textContent='Saved profile name: '+name+'.';
};
renderProfileNames();
window.addEventListener('storage',event=>{
  if (event.storageArea===localStorage && [null,'wash.marc.displayName','wash.joe.displayName'].includes(event.key)) renderProfileNames();
});
window.addEventListener('pageshow',event=>{if(event.persisted)renderProfileNames();});
$('sources').onclick=()=>{
  $('dialogError').textContent='';
  renderProfileSettings();
  $('nameStatus').textContent='';
  $('reviewClear').disabled=mode!=='live' || !state || !state.history.accounts;
  $('replayGuide').disabled=busy || $('profile').disabled;
  $('sourceDialog').showModal();
};
$('reviewClear').onclick=async()=>{
  $('reviewClear').disabled=true;
  try{
    const summary=await request('recordsummary','live');
    if(!$('sourceDialog').open || summary.profile!==profile)return;
    clearSummary=summary;
    renderClearSummary(summary);
    $('clearError').textContent='';$('clearDialog').showModal();
  }catch(e){$('dialogError').textContent=e.message;}
  finally{$('reviewClear').disabled=false;}
};
$('cancelClear').onclick=()=>$('clearDialog').close();
$('clearDialog').addEventListener('close',()=>{clearSummary=null;});
$('confirmClear').onclick=async()=>{
  if(!clearSummary || clearSummary.profile!==profile)return;
  $('confirmClear').disabled=$('cancelClear').disabled=true;
  try{
    await request('clearrecords','live',{confirmProfile:profile,version:clearSummary.version});
    location.reload();
  }catch(e){$('clearError').textContent=e.message;}
  finally{$('confirmClear').disabled=$('cancelClear').disabled=false;}
};
$('brokerSetup').onclick=()=>{
  if(mode==='live')$('sources').click();
  else{$('mode').value='live';$('mode').dispatchEvent(new Event('change'));}
};
$('manageSync').onclick=()=>{$('sourceDialog').close();location.hash='import';};
$('closeDialog').onclick=()=>$('sourceDialog').close();
$('sourceDialog').addEventListener('close',clearCredentialFields);
function setConnecting(active){
  $('connectBtn').disabled=$('quickConnect').disabled=active;
  $('quickConnect').textContent=active?'Connecting…':'Connect TradeStation';
}
async function startSignIn(credentials){
  if($('connectBtn').disabled)return;
  setConnecting(true);
  $('dialogError').textContent='';
  try{
    const callbackPort=$('callbackPort').value;
    localStorage.setItem('wash.'+profile+'.callbackPort',callbackPort);
    const {url}=await request('connect',mode,{...credentials,callbackPort,readAccount:$('readAccount').checked});
    sessionStorage.setItem(returnKey,route());
    clearCredentialFields();location.assign(url);
  }catch(err){
    setConnecting(false);
    if(!$('sourceDialog').open)$('sources').click();
    $('dialogError').textContent=err.message;
  }
}
$('connectForm').onsubmit=e=>{e.preventDefault();void startSignIn(enteredCredentials());};
$('quickConnect').onclick=()=>{
  if(state?.hasKeys){void startSignIn({});return;}
  $('sources').click();
  $('client').focus();
};
window.addEventListener('pageshow',e=>{if(e.persisted){setConnecting(false);void checkSession();}});
for(const id of ['disconnect','forget'])$(id).onclick=async()=>{
  resetCheck();
  try{apply(await request('disconnect',mode,{forget:id==='forget'}));clearCredentialFields();$('dialogError').textContent=id==='forget'?'Saved credentials removed for '+profileName()+'.':'Connection closed.';}
  catch(e){$('dialogError').textContent=e.message;}
};
wireRecords(()=>mode,async data=>{
  ++modeVersion;setMode('live');apply(data);
  if(guideStep==='import'){
    setGuideStep('live');location.hash='scanner';
  }else location.hash='analysis';
},renderGuide);
window.addEventListener('hashchange',safe(navigate));
await safe(async()=>{
  apply(await request('state',mode));await navigate();
  if(!existingWorkspace && !explicitEntry && !localStorage.getItem(guideKey))openGuide();
})();
