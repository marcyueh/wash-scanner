import test from 'node:test';
import assert from 'node:assert/strict';

test('single-symbol history separates permanent and pending amounts and preserves incomplete data',async t=>{
  globalThis.location=new URL('http://localhost/?profile=joe');
  t.after(()=>{delete globalThis.location;});
  const {symbolLossHistory}=await import('../public/ui.js');
  const h={hasTaxableFills:true,bySymbol:[{symbol:'ABC',historical:14,permanent:5.6,pending:9}],review:[]};
  assert.equal(symbolLossHistory(h,'ABC'),'Historical disallowed loss $0.14 · includes $0.06 permanent IRA loss · $0.09 pending IRA tax treatment (separate)');
  assert.equal(symbolLossHistory(h,'NEW'),'Historical disallowed loss $0.00');
  h.review.push({symbol:'XYZ'},{symbol:'ABC'});
  assert.equal(symbolLossHistory(h,'XYZ'),'Historical disallowed loss needs review.');
  assert.match(symbolLossHistory(h,'ABC'),/partial/);
  h.bySymbol[0].outcome={historical:{min:14,max:21},permanent:{min:0,max:0.2},pending:{min:0,max:0}};
  assert.equal(symbolLossHistory(h,'ABC'),'Historical disallowed loss $0.14–$0.21 · includes $0.00–<$0.01 permanent IRA loss');
  assert.equal(symbolLossHistory({...h,hasTaxableFills:false},'ABC'),'');
});

test('calendar counts each symbol on its last active clearance date across month and year boundaries',async t=>{
  globalThis.location=new URL('http://localhost/?profile=joe');
  t.after(()=>{delete globalThis.location;});
  const {clearingDates}=await import('../public/calendar.js');
  const windows=[{symbol:'XYZ',clearDate:'2027-01-02',short:true,cents:110.25},{symbol:'ABC',clearDate:'2026-12-31',cents:45},
    {symbol:'XYZ',clearDate:'2026-12-31',cents:22.25},{symbol:'DEF',clearDate:'2027-01-02',cents:10}];
  const dates=clearingDates(windows);
  assert.deepEqual(dates.get('2026-12-31').symbols.map(r=>r.symbol),['ABC']);
  assert.deepEqual(dates.get('2027-01-02').symbols.map(r=>r.symbol),['DEF','XYZ']);
  assert.equal(dates.get('2027-01-02').symbols[1].windows.length,2);
  assert.equal(dates.get('2026-12-31').riskCents,45);
  assert.equal(dates.get('2027-01-02').riskCents,142.5);
  assert.equal(clearingDates([]).size,0);
});

test('watchlist progress uses completed quote counts and leaves preparation and retry messages unnumbered',async t=>{
  globalThis.location=new URL('http://localhost/?profile=joe');
  t.after(()=>{delete globalThis.location;});
  const {scanQuoteCounts}=await import('../public/ui.js');
  assert.deepEqual(scanQuoteCounts('Reading quotes · 0 / 4,275'),{checked:0,total:4275});
  assert.deepEqual(scanQuoteCounts('Reading daily volume · 15 / 27 · TradeStation retry in 301s'),{checked:15,total:27});
  assert.deepEqual(scanQuoteCounts('Reading quotes · 1,200 / 4,275'),{checked:1200,total:4275});
  for(const text of ['Checking latest brokerage orders…','Waiting 60s before retrying TradeStation.','Reading quotes · 20 / 0'])
    assert.equal(scanQuoteCounts(text),null);
});

test('a Joe tab cannot read or import Marc’s data through an older single-profile server',async t=>{
  globalThis.location=new URL('http://localhost/?profile=joe');
  t.after(()=>{delete globalThis.location;});
  const requests=[];
  t.mock.method(globalThis,'fetch',async (input,options)=>{
    const {pathname}=new URL(input,location);
    requests.push([options.method ?? 'GET',pathname]);
    if (pathname==='/api/state' || pathname==='/api/import') return Response.json({mode:'live'});
    return Response.json({error:'Unknown route.'},{status:404});
  });
  const {request}=await import('../public/ui.js');
  await assert.rejects(request('state','live'),/Restart Wash Scanner/);
  await assert.rejects(request('import','live',{name:'fixture.csv'}),/Restart Wash Scanner/);
  assert.deepEqual(requests,[['GET','/api/profiles/joe/state'],['POST','/api/profiles/joe/import']]);
});
