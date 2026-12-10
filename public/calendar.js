import {el,money,request,table,ticker} from './ui.js';

const monthLabel=new Intl.DateTimeFormat('en-US',{month:'long',year:'numeric',timeZone:'UTC'});
const dayLabel=new Intl.DateTimeFormat('en-US',{weekday:'short',month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
const easternDay=new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:'America/New_York'});
const asDate=iso=>new Date(iso+'T00:00:00Z');
const iso=d=>d.toISOString().slice(0,10);
export const amountText=(min,max)=>max!=null && max-min>1e-7?money(min)+'–'+money(max):money(min);

export function clearingDates(open){
  const dates=new Map();
  for(const [symbol,windows] of Map.groupBy(open,row=>row.symbol)){
    const day=windows.reduce((latest,w)=>w.clearDate>latest?w.clearDate:latest,'');
    if(!dates.has(day))dates.set(day,{symbols:[],riskCents:0,maxCents:0});
    const group=dates.get(day);
    group.symbols.push({symbol,windows});
    for(const window of windows){
      group.riskCents+=window.cents;
      group.maxCents+=window.maxCents??window.cents;
    }
  }
  for(const group of dates.values())group.symbols.sort((a,b)=>a.symbol.localeCompare(b.symbol));
  return dates;
}

let context,month,selected;

function changeText(range,signed=false){
  if(!range)return 'Needs review';
  const format=n=>signed && Math.round(n)>0?'+'+money(n):money(Math.round(n)||0);
  return Math.round(range.min)===Math.round(range.max)?format(range.min):format(range.min)+' to '+format(range.max);
}

async function showChanges(panel,state,date){
  panel.setAttribute('aria-live','polite');
  panel.textContent='Loading loss breakdown…';
  try{
    const {day,rows}=await request('calendar',state.mode,undefined,{account:state.history.scope,date});
    if(!panel.isConnected)return;
    if(!rows.length){panel.textContent='The calendar has changed. Refresh the analysis to see the latest records.';return;}
    const label=dayLabel.format(asDate(day));
    const later=rows.some(r=>!r.laterChange || Math.round(r.laterChange.min) || Math.round(r.laterChange.max));
    const caption=el('p','Earlier exposure uses trades before '+label+'. The change shows what trades on '+label+' added or reduced. All columns use the same active wash-sale windows.','calendar-legend');
    const wrap=el('div',null,'table-wrap');
    rows.sort((a,b)=>(b.current?.max??0)-(a.current?.max??0) || a.symbol.localeCompare(b.symbol));
    const fields=['prior','change',...(later?['laterChange']:[]),'current'];
    const totals=fields.map(key=>{
      if(rows.some(r=>!r[key]))return 'Needs review';
      const range=rows.reduce((sum,r)=>({min:sum.min+r[key].min,max:sum.max+r[key].max}),{min:0,max:0});
      return changeText(range,key==='change' || key==='laterChange');
    });
    table(wrap,['Symbol','Earlier exposure',label+' change',...(later?['Later trades']:[]),'Current loss at risk'],
      [[el('strong','Total'),...totals],...rows.map(r=>[ticker(r.symbol),...fields.map(key=>changeText(r[key],key==='change' || key==='laterChange'))])]);
    panel.replaceChildren(caption,wrap);
    if(rows.some(r=>[r.prior,r.change,r.laterChange,r.current].some(v=>v && Math.round(v.min)!==Math.round(v.max))))
      panel.append(el('p','Ranges reflect possible trade sequences. Change ranges use the outer bounds of the estimates.','calendar-legend'));
  }catch(error){
    const retry=el('button','Retry breakdown','outline');
    retry.type='button';retry.onclick=()=>showChanges(panel,state,date);
    panel.replaceChildren(el('p','Could not load the loss breakdown. '+error.message),retry);
  }
}

export function renderCalendar(target,state,showReview){
  const h=state.history,today=easternDay.format(h.asOf),dates=clearingDates([...h.open,...(h.modeledWindows??[])]);
  const key=[state.profile,state.mode,h.scope,today].join('|');
  if(key!==context){context=key;month=today.slice(0,7);selected=null;}
  const days=[...dates.keys()].sort();
  const weekEnd=asDate(today);weekEnd.setUTCDate(weekEnd.getUTCDate()+7);
  const count=keys=>keys.reduce((n,key)=>n+dates.get(key).symbols.length,0);
  function draw(){
    const first=asDate(month+'-01');
    if(selected?.slice(0,7)!==month)selected=days.find(d=>d.startsWith(month)) || (today.startsWith(month)?today:month+'-01');
    const box=el('div',null,'wash-calendar');
    const stats=el('div',null,'calendar-stats');
    stats.append(el('strong',count(days)+' symbols in active windows'),
      el('span',count(days.filter(d=>d>today && d<=iso(weekEnd)))+' clear in the next 7 days'));
    if(h.review.length){
      const review=el('button',h.review.length+' symbols need review','symbol-link');
      review.onclick=showReview;stats.append(review);
    }
    const bar=el('div',null,'calendar-bar'),title=el('h3',monthLabel.format(first)),nav=el('div',null,'actions');
    for(const [label,step] of [['Previous month',-1],['This month',0],['Next month',1]]){
      const b=el('button',step<0?'‹':step>0?'›':label,'outline');
      b.type='button';b.setAttribute('aria-label',label);b.title=label;
      b.onclick=()=>{first.setUTCMonth(first.getUTCMonth()+step);month=step?iso(first).slice(0,7):today.slice(0,7);selected=null;draw();navFocus(label);};
      nav.append(b);
    }
    function navFocus(label){target.querySelector('[aria-label="'+label+'"]')?.focus();}
    bar.append(title,nav);
    const legend=el('p','Each symbol’s full current loss at risk appears on its latest clearance date. Some shares can clear earlier. Modeled dates use the latest possible outcome.','calendar-legend');
    const grid=el('div',null,'calendar-grid');
    for(const d of ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'])grid.append(el('span',d,'weekday'));
    for(let i=0;i<first.getUTCDay();i++)grid.append(el('span'));
    const last=new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth()+1,0)).getUTCDate();
    for(let i=1;i<=last;i++){
      const date=month+'-'+String(i).padStart(2,'0'),group=dates.get(date),n=group?.symbols.length || 0;
      const amount=amountText(group?.riskCents ?? 0,group?.maxCents);
      const b=el('button',null,'calendar-day');b.type='button';b.dataset.date=date;
      b.append(el('span',i));
      b.append(n?el('strong',n+' '+(n===1?'symbol':'symbols')):el('small','0'));
      b.append(el('small',amount,'calendar-amount'));
      const label=dayLabel.format(asDate(date));
      b.setAttribute('aria-label',label+', '+n+' '+(n===1?'symbol clears':'symbols clear')+', '+amount+' at risk');
      b.setAttribute('aria-pressed',String(date===selected));
      if(date===today)b.setAttribute('aria-current','date');
      b.onclick=()=>{selected=date;draw();target.querySelector('[data-date="'+date+'"]').focus();};
      grid.append(b);
    }
    const detail=el('div',null,'calendar-detail'),group=dates.get(selected),rows=group?.symbols || [];
    detail.append(el('h3',dayLabel.format(asDate(selected))+' · '+rows.length+' '+(rows.length===1?'symbol clears':'symbols clear')+' · '+amountText(group?.riskCents ?? 0,group?.maxCents)+' at risk'));
    const wrap=el('div',null,'table-wrap');
    table(wrap,['Symbol','Replacement action','Shares at risk','Loss at risk','Action clears'],
      rows.flatMap(r=>r.windows.map(w=>[ticker(r.symbol),w.action||(w.short?'Sell or short':'Buy'),w.shares??'—',amountText(w.cents,w.maxCents),(w.modeled?'By ':'')+w.clearDate])),
      'No symbols clear on this date.');
    const panel=el('div');
    if(rows.length){
      const actions=el('details');
      actions.append(el('summary','Replacement actions and shares'),wrap);
      detail.append(panel,actions);
    }else detail.append(wrap);
    box.append(stats,bar,legend,grid,detail);target.replaceChildren(box);
    if(rows.length)showChanges(panel,state,selected);
  }
  draw();
}
