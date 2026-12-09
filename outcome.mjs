// Keep independent dollar bounds for each account view. A cross-account match
// belongs in both participating views and appears once in the combined view.
export function accountInScope(history,scope,account){
  if(scope==='all')return true;
  if(account===history.tradestation?.account)return scope==='tradestation';
  if(scope==='regular')return history.accounts[account]==='taxable';
  return scope==='roth' && history.registrations?.[account]==='Roth IRA';
}

export const exact=range=>range.max-range.min<1e-7;

export function collectOutcome(outcome,state,history){
  outcome.count++;
  outcome.openPosition ||= state.lots.length>0;
  outcome.priorLoss ||= state.hadTaxableLoss;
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
    for(const match of state.matches){
      if(!includes(match.saleAccount) && !includes(match.replacementAccount))continue;
      if(match.treatment!=='IRA sale · review'){values.historical+=match.cents;values.matchCount++;}
      if(match.treatment==='permanent')values.permanent+=match.cents;
      if(match.treatment==='IRA sale · review')values.pending+=match.cents;
    }
    values.exposure=values.risk+values.permanent;
    for(const [key,value] of Object.entries(values)){
      const range=view[key]??={min:value,max:value};
      range.min=Math.min(range.min,value);
      range.max=Math.max(range.max,value);
    }
  }
}
