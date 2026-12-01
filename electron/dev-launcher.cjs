const { spawn } = require('node:child_process');

const electronPath = require('electron');
const electronProcess = spawn(electronPath, ['.'], {
  cwd: process.cwd(),
  detached: true,
  stdio: 'inherit',
});

electronProcess.once('error', (error) => {
  console.error(`Could not start Electron: ${error.message}`);
  process.exitCode = 1;
});

electronProcess.once('exit', (code, signal) => {
  if (signal) {
    console.error(`Electron exited after signal ${signal}.`);
    process.exitCode = 1;
  } else {
    process.exitCode = code ?? 1;
  }
});
