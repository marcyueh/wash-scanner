import {equitySessionDates} from './settlement.mjs';

export function parseDirectory(body) {
  const lines = body.trim().split(/\r?\n/);
  const header = lines.shift().split('|');
  for (const col of ['Symbol', 'Security Name', 'Test Issue', 'ETF', 'Listing Exchange']) {
    if (!header.includes(col)) throw Error('Unexpected Nasdaq directory format.');
  }
  const stocks = new Map();
  for (const line of lines) {
    const row = line.split('|');
    const get = key => row[header.indexOf(key)]?.trim();
    const symbol = get('Symbol'), name = get('Security Name');
    if (get('Test Issue') !== 'N' || get('ETF') === 'Y' || !symbol || !name) continue;
    if (!/^[A-Z]{1,6}(?:\.[A-Z])?$/.test(symbol)) continue;
    if (/\b(warrants?|rights?|preferred|debentures?|notes? due|ETNs?|exchange[- ]traded notes?)\b|(?: - |\s)units?(?:,|$| each consisting)/i.test(name)) continue;
    stocks.set(symbol, {symbol, name});
  }
  if (!stocks.size) throw Error('The stock directory contained no eligible listings.');
  return [...stocks.values()];
}

const num = x => typeof x === 'number' || (typeof x === 'string' && x.trim()) ? Number(x) : NaN;
export function averageDailyVolume(bars,through) {
  const sessions=new Map();
  const required=equitySessionDates(through);
  for(const bar of bars){
    const time=Date.parse(bar.TimeStamp);
    if(!Number.isFinite(time))return null;
    const day=new Date(time).toISOString().slice(0,10);
    if(!required.includes(day))continue;
    if(bar.BarStatus!=null && bar.BarStatus!=='Closed')return null;
    const volume=num(bar.TotalVolume);
    if(sessions.has(day) && sessions.get(day)!==volume)return null;
    sessions.set(day,volume);
  }
  const last=required.map(day=>sessions.get(day));
  if(last.length!==20 || !last.every(v=>Number.isSafeInteger(v) && v>=0))return null;
  return last.reduce((a,b)=>a+b,0)/20;
}

export function readQuote(raw, stock, received = Date.now()) {
  const flags = raw.MarketFlags ?? {};
  const [bid, ask, price, volume] = [raw.Bid, raw.Ask, raw.Last, raw.Volume].map(num);
  if (flags.IsDelayed !== false || flags.IsHalted || flags.IsBats || raw.Error ||
      ![bid, ask, price, volume].every(Number.isFinite) || bid <= 0 || ask < bid || price <= 0 || volume < 0) return null;
  return { ...stock, bid, ask, price, volume, spread: Math.round((ask - bid) * 1e6) / 1e6, received };
}


