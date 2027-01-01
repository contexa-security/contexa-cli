'use strict';

const fs = require('fs-extra');

// Puts a finished temporary file in the place of another in the same folder, in one step: there is always one of the two.
// Windows refuses that for a moment while another program (a virus scanner, a reader) has the file open, so it is tried
// again before it counts as an error.
async function replaceFile(temporary, target) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rename(temporary, target);
      return;
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
        await fs.remove(temporary).catch(() => {});
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

module.exports = { replaceFile };
