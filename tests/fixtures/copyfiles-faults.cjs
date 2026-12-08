const fs = require('node:fs');
const path = require('node:path');

const originalUnlinkSync = fs.unlinkSync;
fs.unlinkSync = function unlinkSyncWithTestFault(file, ...args) {
  if (process.env.COPYFILES_TEST_FAIL_UNLINK === path.basename(String(file))) {
    throw new Error(`injected unlink failure for ${path.basename(String(file))}`);
  }
  return originalUnlinkSync.call(this, file, ...args);
};

const originalWriteFileSync = fs.writeFileSync;
fs.writeFileSync = function writeFileSyncWithTestFault(file, ...args) {
  if (process.env.COPYFILES_TEST_FAIL_WRITE === path.basename(String(file))) {
    throw new Error(`injected write failure for ${path.basename(String(file))}`);
  }
  return originalWriteFileSync.call(this, file, ...args);
};
