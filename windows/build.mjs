// Build from committed blobs only. Never glob a working copy or its data directory.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const files=[
  'assumptions.mjs','basis.mjs','brokerage.mjs','credential-store.mjs','daily-pairing.mjs',
  'import-audit.mjs','launch.mjs','market.mjs','order-sequence.mjs','outcome.mjs',
  'package.json','provider.mjs','reporting.mjs','sample.mjs','server.mjs','settlement.mjs',
  'statement.mjs','storage.mjs','wash.mjs','windows/data.mjs','windows/migrate.mjs',
  'public/app.js','public/calendar.js','public/import-preview.js','public/index.html',
  'public/records.js','public/scan-ranges.js','public/style.css','public/ui.js'
];
export const runtime={
  'node.exe':'48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e',
  'LICENSE':'64baf6633cdbe45fcb8c0cabcb9c278b325b1ff1f828b51481d4e4e2b4c8c7c6'
};
const hash=b=>createHash('sha256').update(b).digest('hex');
function build([compiler,nodeDir,...extra]){
  if(!compiler || !nodeDir || extra.length)throw Error('Usage: node windows/build.mjs <makensis.exe> <official Node 24.24.0 win-x64 folder>. Output is saved in the project release folder.');
  const root=fileURLToPath(new URL('../',import.meta.url));
  const blob=p=>execFileSync('git',['-c','safe.directory='+root.replaceAll('\\','/').replace(/\/$/,''),'show','HEAD:'+p],{cwd:root});
  const stage=mkdtempSync(join(tmpdir(),'wash-build-'));
  try{
    const payload=join(stage,'payload');
    for(const f of files){mkdirSync(dirname(join(payload,f)),{recursive:true});writeFileSync(join(payload,f),blob(f));}
    for(const [file,digest] of Object.entries(runtime)){
      const source=join(nodeDir,file);
      if(hash(readFileSync(source))!==digest)throw Error('Pinned Node 24.24.0 x64 checksum mismatch: '+file);
      copyFileSync(source,join(payload,file==='LICENSE'?'Node-LICENSE.txt':file));
    }
    const version=JSON.parse(readFileSync(join(payload,'package.json'))).version;
    if(!/^\d+\.\d+\.\d+$/.test(version))throw Error('Invalid release version');
    const output=join(root,'release','WashScanner-Setup-'+version+'-x64.exe');mkdirSync(dirname(output),{recursive:true});
    writeFileSync(join(stage,'setup.nsi'),blob('windows/setup.nsi'));
    const paths=[...files,'node.exe','Node-LICENSE.txt'].map(f=>f.replaceAll('/','\\'));
    writeFileSync(join(stage,'remove.nsh'),paths.map(f=>'Delete "$0\\'+f+'"').join('\r\n')+'\r\nRMDir "$0\\windows"\r\nRMDir "$0\\public"\r\nRMDir "$0"\r\n');
    execFileSync(resolve(compiler),['/V2','/DVERSION='+version,'/DOUTPUT='+output,join(stage,'setup.nsi')],{cwd:stage,stdio:'inherit'});
    writeFileSync(output+'.sha256',hash(readFileSync(output))+'  WashScanner-Setup-'+version+'-x64.exe\n');
    console.log(output);
  }finally{rmSync(stage,{recursive:true,force:true});}
}
if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))build(process.argv.slice(2));
