import { createHash } from 'node:crypto';
import { canonical, tradeDate } from './statement.mjs';

const day=86400000;
const hash=value=>createHash('sha256').update(value).digest('hex');
const numeric=value=>value==null || String(value).trim()==='' ? NaN : Number(value);
export async function brokerAccounts(provider,signal) {
  const {Accounts}=await provider.brokerage('accounts',signal);
  if(!Array.isArray(Accounts))throw Error('Invalid TradeStation account list.');
  return Accounts.filter(a=>a.AccountID && ['Cash','Margin','DVP'].includes(a.AccountType) && a.Currency==='USD')
    .map(a=>({id:String(a.AccountID),key:'ts:'+hash(String(a.AccountID)),label:a.AccountType+' •••• '+String(a.AccountID).slice(-4)}));
}

export async function orderUpdates(provider,id,lastSync,signal) {
  const since=tradeDate(Math.max(Date.now()-729*day,(lastSync || 0)-7*day));
  const orders=new Map();
  for(const endpoint of ['historicalorders','orders']){
    const params=new URLSearchParams({pageSize:'600'});
    if(endpoint==='historicalorders')params.set('since',since);
    const tokens=new Set();
    for(;;){
      const page=await provider.brokerage('accounts/'+encodeURIComponent(id)+'/'+endpoint+'?'+params,signal);
      if(!Array.isArray(page.Orders))throw Error('TradeStation returned an incomplete order page.');
      for(const order of page.Orders){
        if(String(order.AccountID)!==id || !order.OrderID || !Array.isArray(order.Legs) || !order.Legs.length)
          throw Error('An order is missing its account, identifier or legs. No changes saved.');
        orders.set(String(order.OrderID),order);
      }
      if(!page.NextToken)break;
      if(tokens.has(page.NextToken))throw Error('TradeStation repeated a page token. Retry the sync.');
      tokens.add(page.NextToken);params.set('nextToken',page.NextToken);
    }
  }
  return {orders,since};
}

function normalize(order,account) {
  const stocks=order.Legs.filter(l=>l.AssetType==='STOCK');
  const symbols=[...new Set(stocks.map(l=>canonical(String(l.Symbol || ''))))];
  if(symbols.includes(''))throw Error('Missing stock symbol in TradeStation history.');
  const derivatives=order.Legs.filter(l=>l.AssetType==='STOCKOPTION' && l.Underlying && numeric(l.ExecQuantity)>0);
  const optionIssues=[...new Set(derivatives.map(l=>canonical(l.Underlying)))].map(symbol=>({account,symbol,reason:'TradeStation option execution on this underlying · review separately'}));
  if(!stocks.length)return {unsupported:true,issues:optionIssues};
  if(stocks.every(l=>numeric(l.ExecQuantity)===0) && !['FLL','FLP','FPR','COR'].includes(order.Status))return {};
  const review=reason=>({issues:[...optionIssues,...symbols.map(symbol=>({symbol,account,reason}))]});
  const fee=numeric(order.CommissionFee)+(order.UnbundledRouteFee===undefined?0:numeric(order.UnbundledRouteFee));
  // FLP is final: the executed shares stand and the remainder was canceled.
  // FPR is still working. A later snapshot replaces the same order ID.
  if(order.Legs.length!==1 || !['FLL','FLP'].includes(order.Status)){
    const result=review('TradeStation partial, corrected or complex order · verify executions');
    for(const issue of result.issues){
      for(const [field,raw] of [['orderFrom',order.OpenedDateTime],['orderThrough',order.ClosedDateTime]]){
        if(/(z|[+-]\d\d:\d\d)$/i.test(raw) && Number.isFinite(Date.parse(raw)))issue[field]=Date.parse(raw);
      }
      issue.orderId=String(order.OrderID);
      issue.status=String(order.Status??'');
      issue.legs=stocks.filter(leg=>canonical(String(leg.Symbol))===issue.symbol).map(leg=>({
        side:leg.BuyOrSell,position:leg.OpenOrClose,
        filled:Number.isFinite(numeric(leg.ExecQuantity))?numeric(leg.ExecQuantity):null,
        price:Number.isFinite(numeric(leg.ExecutionPrice))?numeric(leg.ExecutionPrice):null
      }));
      issue.reportedPrice=Number.isFinite(numeric(order.FilledPrice))?numeric(order.FilledPrice):null;
      issue.reportedFee=Number.isFinite(fee)?fee:null;
    }
    return result;
  }
  const leg=stocks[0], side=String(leg.BuyOrSell).toLowerCase();
  const units=numeric(leg.ExecQuantity),price=numeric(order.FilledPrice ?? leg.ExecutionPrice);
  const time=Date.parse(order.ClosedDateTime);
  const position=String(leg.OpenOrClose || '').toLowerCase();
  const opening=['open','opening'].includes(position);
  if(!Number.isSafeInteger(units) || units<=0 || !Number.isFinite(price) || price<=0 || !Number.isFinite(fee) ||
    !Number.isFinite(time) || !/(z|[+-]\d\d:\d\d)$/i.test(order.ClosedDateTime) || order.Currency!=='USD' ||
    !['buy','sell','sellshort','buytocover'].includes(side) || (!opening && !['close','closing'].includes(position)) ||
    (side==='sellshort' && !opening) || (side==='buytocover' && opening))
    return review('Incomplete TradeStation order economics or position effect · verify broker statement');
  const qty=['buy','buytocover'].includes(side)?units:-units;
  const opened=/(z|[+-]\d\d:\d\d)$/i.test(order.OpenedDateTime)?Date.parse(order.OpenedDateTime):null;
  const fill={account,symbol:symbols[0],time,qty,price,opening,cents:Math.round((-qty*price-fee)*100),instrument:'TradeStation order summary',brokerOpened:opened};
  if(order.Status==='FLP')fill.partialFill=true;
  if(!Number.isFinite(opened) || opened>time || tradeDate(opened)!==tradeDate(time))
    return {fill,...review('TradeStation execution date needs confirmation · check the broker statement')};
  return {fill};
}

export function mergeOrders(current,account,registration,{orders,since},at=Date.now()) {
  if(current.tradestation && current.tradestation.account!==account)
    throw Error('This profile already has a different TradeStation account linked.');
  const previous=current.tradestation;
  const next={...current,accounts:{...current.accounts},registrations:{...current.registrations},batches:{...current.batches}};
  next.accounts[account]=registration==='Taxable'?'taxable':'retirement';
  next.registrations[account]=registration;
  const earliest=previous?.since && previous.since<since?previous.since:since;
  const link=next.tradestation={...previous,account,since:earliest,omitted:{...previous?.omitted}};
  let changed=!previous || previous.since!==earliest || current.registrations?.[account]!==registration;
  const updated=new Set(),issues=[];
  for(const [id,order] of orders){
    const key='ts-order:'+hash(account+'|'+id);
    const row=normalize(order,account);
    updated.add(key);
    if(JSON.stringify(next.batches[key]?.[0])!==JSON.stringify(row.fill)){
      changed=true;
      if(row.fill)next.batches[key]=[row.fill];else delete next.batches[key];
    }
    if(!!link.omitted[key]!==!!row.unsupported){
      changed=true;
      if(row.unsupported)link.omitted[key]=true;else delete link.omitted[key];
    }
    for(const item of row.issues || [])issues.push({...item,brokerOrder:key});
  }
  const earlier=current.issues.filter(i=>updated.has(i.brokerOrder)).sort((a,b)=>a.brokerOrder.localeCompare(b.brokerOrder));
  issues.sort((a,b)=>a.brokerOrder.localeCompare(b.brokerOrder));
  if(JSON.stringify(earlier)!==JSON.stringify(issues)){
    changed=true;next.issues=current.issues.filter(i=>!updated.has(i.brokerOrder)).concat(issues);
  }
  if(!changed && tradeDate(at)===tradeDate(previous.syncedAt))return current;
  const fills=Object.entries(next.batches).filter(([key])=>key.startsWith('ts-order:')).map(([,batch])=>batch[0]);
  link.syncedAt=at;
  link.unsupported=Object.keys(link.omitted).length;
  link.review=next.issues.filter(i=>i.brokerOrder).length;
  const log={account,name:'TradeStation order sync',at,fills:fills.length,symbols:new Set(fills.map(f=>f.symbol)).size,reconciled:'—'};
  next.imports=[log,...next.imports.filter(i=>i.account!==account)];
  return next;
}
