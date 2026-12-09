import { join, resolve } from 'node:path';

export function installedDataDir() {
  return resolve(process.env.WASH_DATA_DIR || join(process.env.LOCALAPPDATA,'WashScanner','Data'));
}
