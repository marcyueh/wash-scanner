import { emptyHistory } from './statement.mjs';

const tape = [
  ['ARVX','Arvex Systems',42.12,0.72], ['BLVN','Belvan Instruments',31.50,0.48],
  ['CRST','Crestline Networks',68.20,0.64], ['DALT','Dalton Materials',26.05,0.42],
  ['ELMR','Elmar Photonics',55.10,0.58], ['FNRG','Fenridge Energy',18.44,0.45],
  ['GLDN','Gilden Labs',74.32,0.87], ['HLIX','Helixfield Group',36.91,0.52],
  ['IRDN','Iridon Services',12.72,0.12], ['JUNO','Junora Medical',45.05,0.33],
  ['KSTN','Kestane Holdings',23.50,0.61], ['LUMR','Lumera Devices',84.22,1.06],
];
export function sampleQuotes(received) {
  return tape.map(([symbol,name,bid,spread],index) => ({symbol,name,bid,ask:+(bid+spread).toFixed(2),
    price:+(bid+spread/2).toFixed(2),volume:80000+index*235000,avgVolume:125000+index*270000,spread,received}));
}
export function sampleHistory(now) {
  const h = emptyHistory();
  h.accounts.sample = 'taxable';
  h.accounts.sampleRoth = 'retirement';
  h.registrations={sample:'Taxable',sampleRoth:'Roth IRA'};
  const sessions=[];
  const session=new Date(now);
  session.setUTCHours(15,0,0,0);
  while(sessions.length<4){
    if(session.getTime()+3600000<=now && ![0,6].includes(session.getUTCDay()))sessions.push(session.getTime());
    session.setUTCDate(session.getUTCDate()-1);
  }
  for (const [symbol,shares,loss] of [['ARVX',40,10],['GLDN',100,26],['IRDN',30,5]]) {
    const time = sessions[0]+(shares+20)*11000;
    const price = tape.find(q=>q[0]===symbol)[2];
    h.batches[symbol] = [
      {account:'sample',symbol,time,qty:shares,price,opening:true,cents:-Math.round(price*100)*shares},
      {account:'sample',symbol,time:time+18000,qty:-shares,price:price-loss/100,opening:false,cents:(Math.round(price*100)-loss)*shares},
    ];
  }
  h.batches.roth=[{account:'sampleRoth',symbol:'GLDN',time:sessions[0]+1800000,qty:25,price:74,opening:true,cents:-185000}];
  for (const [symbol,offset,orders] of [
    ['BLVN',4,[[100,31.55],[-100,31.40],[100,31.35]]],
    ['CRST',3,[[75,67.85],[-75,68.04]]],
    ['HLIX',2,[[50,36.45],[-50,36.52]]],
  ]) {
    h.batches[symbol]=orders.map(([qty,price],i)=>({account:'sample',symbol,qty,price,opening:qty>0,
      time:sessions[offset-1]+i*24000,cents:-Math.round(price*100)*qty}));
  }
  h.issues.push({account:'sample',symbol:'KSTN',reason:'Missing opening lots or earlier fills'});
  return h;
}
