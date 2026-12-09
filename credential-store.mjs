import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';

// Pass payloads through standard input. The command line contains only fixed code.
function dpapi(payload, operation) {
  if (process.platform !== 'win32') throw Error('Remembering credentials requires Windows.');
  const executable = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    '$result = [System.Security.Cryptography.ProtectedData]::' + operation + '($bytes, $null, $scope)',
    '[Console]::Out.Write([Convert]::ToBase64String($result))'
  ].join('\n');
  const result = spawnSync(executable, ['-NoProfile','-NonInteractive','-Command',script], {
    input: payload.toString('base64'), encoding:'utf8', windowsHide:true, timeout:15000
  });
  if (result.status !== 0 || !result.stdout) throw Error('Windows could not access the scanner credentials for this user account.');
  return Buffer.from(result.stdout.trim(),'base64');
}

export function loadKeys(file) {
  let sealed;
  try { sealed = readFileSync(file); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
  const keys = JSON.parse(dpapi(sealed,'Unprotect').toString('utf8'));
  if (typeof keys.id !== 'string' || !keys.id || typeof keys.secret !== 'string' || !keys.secret) throw Error('Invalid saved credentials.');
  return keys;
}

export function workspaceKeys(directory) {
  const identity = [process.env.USERDOMAIN || '',userInfo().username].join('\\').toLowerCase();
  const suffix = createHash('sha256').update(identity).digest('hex');
  const personal = join(directory,'tradestation.'+suffix+'.dpapi');
  const legacy = join(directory,'tradestation.dpapi');
  try {
    const personalKeys = loadKeys(personal);
    if (personalKeys) return {file:personal,keys:personalKeys};
  }catch {return {file:personal,keys:null,locked:true};}
  try { return {file:legacy,keys:loadKeys(legacy)}; }
  catch {
    // Another Windows identity can read the file but cannot decrypt its contents.
    return {file:personal,keys:null,locked:true};
  }
}

export function saveKeys(file, id, secret) {
  const sealed = dpapi(Buffer.from(JSON.stringify({id,secret})), 'Protect');
  mkdirSync(dirname(file),{recursive:true});
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp,sealed,{flag:'wx',mode:0o600});
    renameSync(temp,file);
  } finally { rmSync(temp,{force:true}); }
}

export function forgetKeys(file) { rmSync(file,{force:true}); }
