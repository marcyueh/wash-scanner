import {tradeDate} from './statement.mjs';

// Keep independent dollar bounds for each account view. A cross-account match
// belongs in both participating views and appears once in the combined view.
export function accountInScope(history,scope,account){
  if(scope==='all')return true;
  if(account===history.tradestation?.account)return scope==='tradestation';
  if(scope==='regular')return history.accounts[account]==='taxable';
  return scope==='roth' && history.registrations?.[account]==='Roth IRA';
}

export const exact=range=>range.max-range.min<1e-7;

// Long losses follow the taxable sale. Short losses use the ledger's estimated completion date.
export const lossYear = match => (match.completion || tradeDate(match.sale)).slice(0,4);
const yearTotals=()=>({historical:0,permanent:0,pending:0,matchCount:0});
function addMatch(values,match){
  if(match.treatment==='IRA sale · review'){values.pending+=match.cents;return;}
  values.historical+=match.cents;
  values.matchCount++;
  if(match.treatment==='permanent')values.permanent+=match.cents;
}
function extendRanges(ranges,values,priorZero=false){
  for(const [key,value] of Object.entries(values)){
    const range=ranges[key]??={min:priorZero?0:value,max:priorZero?0:value};
    range.min=Math.min(range.min,value);
    range.max=Math.max(range.max,value);
  }
}
export function collectOutcome(outcome,state,history){
  outcome.count++;
  outcome.openPosition ||= state.lots.length>0;
  outcome.priorLoss ||= state.hadTaxableLoss;
  const years=state.matches.map(lossYear);
  outcome.years??={};
  for(const scope of ['all','regular','tradestation','roth']){
    const includes=account=>accountInScope(history,scope,account);
    const values={buy:0,sell:0,permanent:0,pending:0,historical:0,matchCount:0,carried:0};
    const view=outcome.views[scope]??={};
    for(const loss of state.losses){
      if(!includes(loss.account))continue;
      values[loss.short?'sell':'buy']+=loss.qty*loss.perShare;
      const key=loss.short?'lastShortDay':'lastLongDay';
      view[key]=Math.max(view[key]??-Infinity,loss.day);
    }
    values.risk=values.buy+values.sell;
    for(const lot of state.lots)if(includes(lot.account))values.carried+=lot.qty*lot.adjustment;
    const byYear={};
    for(const [i,match] of state.matches.entries()){
      if(!includes(match.saleAccount) && !includes(match.replacementAccount))continue;
      addMatch(values,match);
      addMatch(byYear[years[i]]??=yearTotals(),match);
    }
    const annual=outcome.years[scope]??={};
    for(const year of new Set([...Object.keys(annual),...Object.keys(byYear)])){
      extendRanges(annual[year]??={},byYear[year]??yearTotals(),outcome.count>1);
    }
    values.exposure=values.risk+values.permanent;
    extendRanges(view,values);
  }
}
