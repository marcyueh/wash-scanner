import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { installedDataDir } from './windows/data.mjs';

const root=fileURLToPath(new URL('.',import.meta.url));
const installed=process.argv.includes('--installed');
if(installed){
  process.env.WASH_DATA_DIR=installedDataDir();
  process.env.WASH_INSTANCE=createHash('sha256').update(root+'\0'+process.env.WASH_DATA_DIR).digest('hex');
}
const address='http://127.0.0.1:'+Number(process.env.WASH_PORT||8726);
async function running() {
  let status;
  try {
    const res=await fetch(address+'/api/health',{signal:AbortSignal.timeout(1000)});
    status=await res.json();
  }catch{return false;}
  if(status.app!=='wash-scanner')return false;
  if(installed && status.instance!==process.env.WASH_INSTANCE)
    throw Error('Another Wash Scanner workspace is running. Close its server window, then open the installed app again.');
  return true;
}
async function launch(){
  if(!await running()){
    const server=spawn(process.execPath,['server.mjs'],{cwd:root,stdio:'inherit'});
    server.on('exit',code=>{process.exitCode=code??1;});
    for(let i=0;i<80 && !await running();i++){
      if(server.exitCode!==null || server.signalCode!==null)break;
      await new Promise(resolve=>setTimeout(resolve,150));
    }
  }
  if(!await running())throw Error('Wash Scanner could not start at '+address+'. Check whether the port is already in use.');
  if(!process.argv.includes('--no-browser'))
    spawn('rundll32.exe',['url.dll,FileProtocolHandler',address],{stdio:'ignore',windowsHide:true}).unref();
}
try{await launch();}catch(e){
  console.error(e.message);process.exitCode=1;
  if(installed && process.stdin.isTTY){
    const prompt=createInterface({input:process.stdin,output:process.stderr});
    try{await prompt.question('Press Enter to close.');}finally{prompt.close();}
  }
}
