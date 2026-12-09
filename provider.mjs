import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { averageDailyVolume, parseDirectory } from './market.mjs';

const signin = 'https://signin.tradestation.com';
const market = 'https://api.tradestation.com/v3/marketdata/';
const directory = 'https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqtraded.txt';
export function retrySeconds(headers,now=Date.now()){
  const retry=headers.get('retry-after');
  const seconds=value=>value && /^\d+$/.test(value)?Number(value):NaN;
  let delay=seconds(retry);
  if(!Number.isFinite(delay) && retry && /[A-Za-z]{3},/.test(retry))delay=Math.ceil((Date.parse(retry)-now)/1000);
  if(!Number.isFinite(delay))delay=seconds(headers.get('x-ratelimit-reset'));
  return Number.isFinite(delay)?Math.max(1,delay):60;
}
export class TradeStation {
  constructor(clientId = '', secret = '') {
    this.clientId = clientId;
    this.secret = secret;
  }
  begin(id, secret, redirect = 'http://localhost:3000', readAccount=true) {
    const clientId = id || this.clientId, clientSecret = secret || this.secret;
    if (!clientId || !clientSecret) throw Error('Enter both your API key and client secret.');
    this.pending = { state: randomBytes(32).toString('hex'), until: Date.now() + 600000, clientId, clientSecret, redirect,readAccount };
    const scope='openid offline_access MarketData'+(readAccount?' ReadAccount':'');
    const query = new URLSearchParams({response_type:'code', client_id:clientId, redirect_uri:redirect, audience:'https://api.tradestation.com', scope, prompt:'login', state:this.pending.state});
    return signin + '/authorize?' + query;
  }
  async exchange(fields) {
    let result;
    try {
      result = await fetch(signin + '/oauth/token', { method:'POST', body:new URLSearchParams(fields), signal:AbortSignal.timeout(15000) });
    } catch (cause) {
      const denied=cause.cause?.code==='EACCES' || cause.cause?.errors?.some(e=>e.code==='EACCES');
      throw Error(denied?'Windows blocked the scanner’s outbound connection to TradeStation. Start Wash Scanner with network access, then reconnect.':
        'The scanner could not reach TradeStation’s sign-in service. Check the network connection, then start a fresh sign-in.',{cause});
    }
    if (!result.ok) {
      const data = await result.json().catch(() => ({}));
      const error = Error('TradeStation authorization failed (' + result.status + '). Check the key and registered callback, then reconnect.');
      error.invalidGrant = data.error === 'invalid_grant';
      throw error;
    }
    const token = await result.json();
    if (!token.access_token) throw Error('TradeStation did not return an access token.');
    return token;
  }
  async finish(code, state) {
    const p = this.pending;
    if (!p || p.exchanging || p.state !== state || p.until < Date.now()) throw Error('Authorization expired or did not match. Connect again.');
    p.exchanging = true;
    try {
      if (!code) throw Error('TradeStation authorization was cancelled.');
      const token = await this.exchange({grant_type:'authorization_code', client_id:p.clientId, client_secret:p.clientSecret, code, redirect_uri:p.redirect});
      if (this.pending !== p) throw Error('TradeStation sign-in was cancelled or replaced.');
      this.clientId = p.clientId;
      this.secret = p.clientSecret;
      this.accountAccess=token.scope?token.scope.split(' ').includes('ReadAccount'):p.readAccount;
      this.store(token);
    } finally {
      if (this.pending === p) this.pending = null;
    }
  }
  store(token, fallbackRefresh) {
    this.auth = {access:token.access_token, refresh:token.refresh_token || fallbackRefresh, until:Date.now() + Number(token.expires_in || 1200) * 1000};
  }
  async access() {
    if (!this.auth) throw Error('Connect your TradeStation account to scan.');
    if (Date.now() < this.auth.until - 30000) return this.auth.access;
    if (!this.auth.refresh) { this.auth = null; throw Error('Your TradeStation session expired. Reconnect to continue.'); }
    if (!this.renewing) {
      const previous = this.auth;
      this.renewing = this.exchange({grant_type:'refresh_token', refresh_token:previous.refresh, client_id:this.clientId, client_secret:this.secret})
        .then(token => { if (this.auth !== previous) throw Error('TradeStation session changed.'); this.store(token,previous.refresh); return this.auth.access; })
        .catch(err => { if (err.invalidGrant && this.auth === previous) this.auth = null; throw err; })
        .finally(() => { this.renewing = null; });
    }
    return this.renewing;
  }
  async stocks(signal) {
    if (this.list?.until > Date.now()) return this.list.stocks;
    const response = await fetch(directory, {signal:AbortSignal.any([signal, AbortSignal.timeout(30000)])});
    if (!response.ok) throw Error('Nasdaq symbol directory returned HTTP ' + response.status);
    const stocks = parseDirectory(await response.text());
    this.list = {stocks, until:Date.now() + 3600000};
    return stocks;
  }
  async brokerage(path,signal) {
    const response=await this.request(path,signal,undefined,'https://api.tradestation.com/v3/brokerage/');
    const result=await response.json();
    if(result.Errors?.length)throw Error('TradeStation returned an incomplete brokerage response. Retry the sync.');
    return result;
  }
  async request(path, signal, onWait = () => {}, base=market) {
    let refreshed = false;
    for (let attempt = 0; ; ) {
      signal.throwIfAborted();
      const access = await this.access();
      const response = await fetch(base + path, {headers:{Authorization:'Bearer ' + access}, signal:AbortSignal.any([signal,AbortSignal.timeout(360000)])});
      if (response.ok) return response;
      await response.body?.cancel();
      if (response.status === 401 && this.auth) {
        if (!refreshed) {
          refreshed = true;
          if (this.auth.access === access) this.auth.until = 0;
          continue;
        }
        if (this.auth.access === access) this.auth = null;
      }
      if (![429,502,503,504].includes(response.status) || attempt === 3) {
        const error = Error(response.status === 401 ? 'TradeStation rejected the session. Reconnect to continue.' : 'TradeStation request failed (HTTP ' + response.status + ').'+(response.status===403 && base!==market?' Reconnect with ReadAccount permission.':''));
        error.status = response.status;
        throw error;
      }
      const wait = response.status === 429 ? retrySeconds(response.headers) : 2 ** attempt;
      if(wait*1000>2147483647)throw Error('TradeStation requested an extended retry delay. Try another scan later.');
      onWait(Date.now()+wait*1000);
      try { await sleep(wait * 1000, undefined, {signal}); }
      finally {onWait(0);}
      attempt++;
    }
  }
  async quotes(symbols, signal, onWait) {
    // Pace request starts even across repeated manual scans.
    await sleep(Math.max(0, (this.nextRequest || 0) - Date.now()), undefined, {signal});
    this.nextRequest = Date.now() + 700;
    const response = await this.request('quotes/' + symbols.map(encodeURIComponent).join(','), signal, onWait);
    const data = await response.json();
    if (!Array.isArray(data.Quotes) && !Array.isArray(data.Errors)) throw Error('Unexpected TradeStation quote response.');
    return data.Quotes || [];
  }
  async dailyVolume(symbol,through,signal,onWait){
    if(this.volumeThrough!==through){
      this.volumeThrough=through;
      this.dailyVolumes=new Map();
    }
    const cache=this.dailyVolumes;
    if(cache.has(symbol))return cache.get(symbol);
    const params=new URLSearchParams({unit:'Daily',interval:'1',barsback:'20',lastdate:through+'T23:59:59Z'});
    let response;
    try{
      response=await this.request('barcharts/'+encodeURIComponent(symbol)+'?'+params,
        signal,onWait);
    }catch(e){if(e.status===404)return null;throw e;}
    const data=await response.json();
    if(!Array.isArray(data.Bars) || data.Error)throw Error('TradeStation returned an incomplete daily bar response.');
    const average=averageDailyVolume(data.Bars,through);
    cache.set(symbol,average);
    return average;
  }
}

