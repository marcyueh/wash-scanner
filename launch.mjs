import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const address = 'http://127.0.0.1:8726';
async function running() {
  try {
    const res = await fetch(address+'/api/health',{signal:AbortSignal.timeout(1000)});
    return (await res.json()).app === 'wash-scanner';
  } catch { return false; }
}
if (!await running()) {
  const server = spawn(process.execPath,['server.mjs'],{cwd:fileURLToPath(new URL('.',import.meta.url)),stdio:'inherit'});
  server.on('exit',code => { process.exitCode = code ?? 1; });
  for (let i=0; i<40 && !await running(); i++) {
    if (server.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve,150));
  }
}
if (!await running()) throw Error('Wash Scanner could not start on port 8726.');
spawn('rundll32.exe',['url.dll,FileProtocolHandler',address],{stdio:'ignore',windowsHide:true}).unref();
