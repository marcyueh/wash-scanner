export const $ = id => document.getElementById(id);
const selected = new URLSearchParams(location.search).get('profile') ?? localStorage.getItem('wash.profile');
export const profile = selected === 'joe' ? 'joe' : 'marc';
export function profileName(id = profile) {
  return localStorage.getItem('wash.' + id + '.displayName') || (id === 'joe' ? 'Joe' : 'Marc');
}
export function preference(key) {
  return localStorage.getItem('wash.'+profile+'.'+key) ?? (profile==='marc' ? localStorage.getItem('wash.'+key) : null);
}
const formatter=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',month:'short',day:'numeric',year:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
export const stamp = value => value==null ? '—' : formatter.format(value);
export const price = v => v==null ? '—' : v.toLocaleString('en-US',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:4});
export const money = cents => cents==null ? '—' : price(Math.round(cents)/100);
export const symbolText = symbols => symbols.join(',');

// Use the same per-symbol totals and modeled bounds as Wash-sale analysis.
export function symbolLossHistory(history,symbol){
  if(!history.hasTaxableFills)return '';
  const row=history.bySymbol.find(r=>r.symbol===symbol);
  const unresolved=history.review.some(r=>r.symbol===symbol) && !row?.outcome;
  if(unresolved && !row)return 'Historical disallowed loss needs review.';
  const bounds=key=>row?.outcome?.[key]??{min:row?.[key]??0,max:row?.[key]??0};
  const amount=n=>n>0 && n<1?'<$0.01':money(n);
  const display=key=>{
    const {min,max}=bounds(key),low=amount(min),high=amount(max);
    return low===high?low:low+'–'+high;
  };
  const parts=[(unresolved?'Confirmed historical disallowed loss (partial)':'Historical disallowed loss')+' '+display('historical')];
  if(bounds('permanent').max>0)parts.push('includes '+display('permanent')+' permanent IRA loss');
  if(bounds('pending').max>0)parts.push(display('pending')+' pending IRA tax treatment (separate)');
  return parts.join(' · ');
}

export function wireWatchlists(currentMode,currentResult){
  const prefix=()=> 'wash.'+profile+'.'+currentMode()+'.watchlist.';
  const groupSize=100,group=$('savedGroup');
  let lists=new Map(),draft,editKey,deleteTarget,selectedKey;
  function selectedSymbols(list){
    if(group.value==='all')return list.symbols;
    const start=Number(group.value);
    return list.symbols.slice(start,start+groupSize);
  }
  function showGroup(){
    const list=lists.get($('savedList').value);
    if(!list)return;
    const symbols=selectedSymbols(list);
    $('savedTickers').textContent=symbolText(symbols);
    $('copySaved').textContent='Copy '+symbols.length+(symbols.length===1?' symbol':' symbols');
  }
  function showSelection(){
    const key=$('savedList').value,list=lists.get(key);
    const previous=key===selectedKey?group.value:'0';
    selectedKey=key;
    group.replaceChildren();
    if(!list)return;
    const count=list.symbols.length;
    for(let start=0;start<count;start+=groupSize){
      const end=Math.min(start+groupSize,count);
      group.add(new Option(start+1===end?'Symbol '+end:'Symbols '+(start+1)+'–'+end,String(start)));
    }
    $('savedGroupLabel').hidden=count<=groupSize;
    if(count>groupSize)group.add(new Option('All '+count+' symbols','all'));
    if([...group.options].some(option=>option.value===previous))group.value=previous;
    $('savedMeta').textContent=list.symbols.length+' symbols · Scan from '+stamp(list.received)+' ET. Import recent trades and run a new scan to check current eligibility.';
    showGroup();
  }
  function refresh(selected=$('savedList').value){
    const items=[];
    for(let i=0;i<localStorage.length;i++){
      const key=localStorage.key(i);
      if(!key?.startsWith(prefix()))continue;
      try{
        const item=JSON.parse(localStorage.getItem(key));
        if(typeof item?.name==='string' && Number.isFinite(item.savedAt) && Number.isFinite(item.received) &&
          Array.isArray(item.symbols) && item.symbols.length && item.symbols.every(s=>typeof s==='string'))items.push([key,item]);
      }catch{/* Omit unreadable entries without overwriting the saved list. */}
    }
    items.sort((a,b)=>b[1].savedAt-a[1].savedAt);
    lists=new Map(items);
    $('savedCount').textContent='('+lists.size+')';
    $('savedEmpty').hidden=!!lists.size;
    $('savedEmpty').textContent='No saved '+(currentMode()==='sample'?'sample':'live')+' watchlists for '+profileName()+' in this browser.';
    $('savedControls').hidden=!lists.size;
    $('savedList').replaceChildren(...items.map(([key,item])=>new Option(item.name+' · '+stamp(item.savedAt)+' ET',key)));
    if(lists.has(selected))$('savedList').value=selected;
    showSelection();
  }
  $('savedList').onchange=showSelection;
  group.onchange=showGroup;
  $('copySaved').onclick=safe(async()=>{
    const list=lists.get($('savedList').value);
    if(!list)return;
    const symbols=selectedSymbols(list);
    const range=group.selectedOptions[0].text;
    await navigator.clipboard.writeText(symbolText(symbols));
    message('Copied '+range.toLowerCase()+' from “'+list.name+'”.');
  });
  $('saveWatchlist').onclick=safe(async()=>{
    const result=await currentResult();
    if(!result?.rows.length)return;
    editKey=null;
    draft={symbols:result.rows.map(q=>q.symbol),received:result.received};
    openNameDialog('Save','Scan '+stamp(result.received)+' ET');
  });
  $('renameSaved').onclick=()=>{
    editKey=$('savedList').value;
    draft=lists.get(editKey);
    if(draft)openNameDialog('Rename',draft.name);
  };
  function openNameDialog(action,name){
    $('saveListHeading').textContent=action+' watchlist';
    $('submitList').textContent=action;
    $('saveListInfo').textContent=draft.symbols.length+' matching symbols · '+profileName()+' · '+(currentMode()==='live'?'Live market':'Sample data');
    $('listName').value=name;
    $('listError').textContent='';
    $('saveListDialog').showModal();
    $('listName').select();
  }
  function stillCurrent(key,original,dialog){
    const current=JSON.parse(localStorage.getItem(key));
    if(key.startsWith(prefix()) && current?.name===original.name)return current;
    dialog.close();
    refresh(key);
    message('The saved list changed. Select it again to continue.',true);
    return null;
  }
  $('cancelList').onclick=()=>$('saveListDialog').close();
  $('saveListDialog').onclose=()=>{draft=null;};
  $('saveListForm').onsubmit=e=>{
    e.preventDefault();
    const name=$('listName').value.trim();
    if(!name){$('listError').textContent='Enter a watchlist name.';return;}
    if(!draft)return;
    try{
      const key=editKey || prefix()+crypto.randomUUID();
      const list=editKey?stillCurrent(key,draft,$('saveListDialog')):{...draft,savedAt:Date.now()};
      if(!list)return;
      localStorage.setItem(key,JSON.stringify({...list,name}));
      refresh(key);
      $('savedLists').open=true;
      $('saveListDialog').close();
      message((editKey?'Renamed watchlist to “':'Saved “')+name+'”.');
    }catch{ $('listError').textContent='Could not save this watchlist in browser storage.'; }
  };
  const deleteDialog=$('deleteListDialog');
  $('deleteSaved').onclick=()=>{
    const key=$('savedList').value,list=lists.get(key);
    if(!list)return;
    deleteTarget={key,list};
    $('deleteListInfo').textContent='Remove “'+list.name+'” ('+list.symbols.length+' symbols) from '+profileName()+'’s saved '+(currentMode()==='live'?'live':'sample')+' watchlists?';
    deleteDialog.showModal();
  };
  $('cancelDeleteList').onclick=()=>deleteDialog.close();
  deleteDialog.onclose=()=>{deleteTarget=null;};
  $('confirmDeleteList').onclick=safe(()=>{
    if(!deleteTarget)return;
    const {key,list}=deleteTarget;
    if(!stillCurrent(key,list,deleteDialog))return;
    localStorage.removeItem(key);
    deleteDialog.close();
    refresh();
    (lists.size?$('savedList'):$('savedLists').querySelector('summary')).focus();
    message('Deleted “'+list.name+'”.');
  });
  window.addEventListener('storage',e=>{if(e.key===null || e.key.startsWith(prefix()))refresh();});
  return refresh;
}
export function el(tag,text,cls) {
  const n=document.createElement(tag);
  if (text!=null) n.textContent=text;
  if (cls) n.className=cls;
  return n;
}
export function message(text,error=false) {
  $('alert').hidden=!text;
  $('alert').setAttribute('role',error?'alert':'status');
  $('alert').textContent=text || '';
}
export function safe(fn) { return async event=>{try{await fn(event);}catch(e){message(e.message,true);}}; }
export function table(target,columns,rows,empty) {
  target.replaceChildren();
  if (!rows.length) {target.append(el('p',empty,'empty'));return;}
  const t=el('table'),head=t.createTHead().insertRow(),body=t.createTBody();
  for (const title of columns) {const th=el('th',title);th.scope='col';head.append(th);}
  for (const fields of rows) {
    const row=body.insertRow();
    for (const field of fields) {const cell=row.insertCell();if(field instanceof Node)cell.append(field);else cell.textContent=field??'—';}
  }
  target.append(t);
}
export function metrics(target,items) {
  target.replaceChildren(...items.map(([label,value,detail])=>{
    const n=el('div'),amount=el('strong');amount.append(value);
    n.append(el('span',label),amount,el('small',detail));return n;
  }));
}
export function ticker(symbol) {
  const b=el('button',symbol,'symbol-link');
  b.title='View '+symbol+' executions';
  b.onclick=()=>{ $('tradeSymbol').value=symbol;$('tradeSymbol').dataset.exact='1';$('tradeSide').value='all';$('tradeDay').value='';
    $('washOnly').checked=false;$('tradeTabs').dataset.view='fills';
    if(location.hash==='#history')$('tradeTabs').querySelector('button[data-view="fills"]').click();
    else location.hash='history'; };
  return b;
}
// The live service reports completed batches as a localized count in its status message.
export function scanQuoteCounts(message) {
  const match=/^Reading (?:quotes|daily volume) · ([\d.,\s]+) \/ ([\d.,\s]+)(?: · TradeStation retry in \d+s)?$/.exec(message);
  if(!match)return null;
  const [checked,total]=match.slice(1).map(n=>Number(n.replace(/\D/g,'')));
  return total>0 && checked<=total?{checked,total}:null;
}
export async function request(path,mode,data,params={},signal) {
  const res=await fetch('/api/profiles/'+profile+'/'+path+'?'+new URLSearchParams({mode,...params}),data===undefined?{signal}:{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal
  });
  const result=await res.json();
  if(res.status===404) throw Error('Restart Wash Scanner to load the server with profile support, then refresh this page.');
  if(!res.ok)throw Object.assign(Error(result.error || 'Request failed.'),{code:result.code});
  return result;
}
