import { copyFile, mkdir, mkdtemp, readFile, readdir, lstat, rename, rm, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { parseEnv } from 'node:util';
import { installedDataDir } from './data.mjs';
import { saveKeys } from '../credential-store.mjs';

const allowed=/^(?:history\.json|settings\.json|sample-settings\.json|tradestation(?:\.[a-f0-9]{64})?\.dpapi)$/;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function inspect(dir) {
  const files=new Map();
  for(const account of ['', 'joe']) {
    const folder=join(dir,account);
    let entries;
    try {
      if(!(await lstat(folder)).isDirectory())throw Error('Profile folder must be a directory, not a link.');
      entries=await readdir(folder,{withFileTypes:true});
    } catch(e) { if(account && e.code==='ENOENT')continue; throw e; }
    for(const f of entries.filter(f=>allowed.test(f.name))) {
      if(!f.isFile())throw Error('Expected a regular workspace file.');
      const name=join(account,f.name),bytes=await readFile(join(dir,name));
      if(f.name.endsWith('.json'))JSON.parse(bytes);
      files.set(name,hash(bytes));
    }
  }
  return files;
}
async function same(expected,dir) {
  const actual=await inspect(dir);
  if(actual.size!==expected.size || [...expected].some(([f,h])=>actual.get(f)!==h))
    throw Error('Workspace changed during copying. Close the old scanner and retry.');
}
async function migrate(input) {
  if(!input)throw Error('Choose the source application folder containing .local.');
  const source=await realpath(join(resolve(input),'.local')), target=installedDataDir();
  const rel=relative(source,target);
  if(!rel || (!isAbsolute(rel) && rel.split(/[\\/]/)[0]!=='..'))throw Error('Choose a separate destination for installed records.');
  try{await lstat(target);throw Error('Installed data already exists. Migration cannot overwrite it.');}
  catch(e){if(e.code!=='ENOENT')throw e;}
  // Reserve the workspace port so the old scanner cannot write while copying.
  const guard=createServer();
  await new Promise((ok,fail)=>{guard.once('error',()=>fail(Error('Close the old scanner before migrating.')));guard.listen(Number(process.env.WASH_PORT||8726),'127.0.0.1',ok);});
  let stage;
  try {
    const files=await inspect(source);
    if(!files.size)throw Error('No supported records, settings or saved keys were found.');
    await mkdir(dirname(target),{recursive:true});
    stage=await mkdtemp(join(dirname(target),'.migration-'));
    for(const name of files.keys()) {
      await mkdir(dirname(join(stage,name)),{recursive:true});
      await copyFile(join(source,name),join(stage,name));
    }
    await same(files,stage);await same(files,source);
    // Marc's source copy can obtain its key from .env instead of a DPAPI file.
    let env={};
    try{env=parseEnv(await readFile(join(resolve(input),'.env'),'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;}
    if(env.TS_CLIENT_ID || env.TS_CLIENT_SECRET){
      if(!env.TS_CLIENT_ID || !env.TS_CLIENT_SECRET)throw Error('The TradeStation key in .env is incomplete.');
      if(![...files.keys()].some(f=>basename(f)===f && f.endsWith('.dpapi')))
        saveKeys(join(stage,'tradestation.dpapi'),env.TS_CLIENT_ID,env.TS_CLIENT_SECRET);
    }
    await rename(stage,target);stage=null;
    console.log('Copied and verified the existing workspace. Open the same browser profile to access saved watchlists.');
  }finally{guard.close();if(stage)await rm(stage,{recursive:true,force:true});}
}
try{await migrate(process.argv[2]);}catch(e){console.error(e instanceof SyntaxError?'A workspace file contains invalid JSON.':e.message);process.exitCode=1;}
