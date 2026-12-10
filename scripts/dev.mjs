import { spawn } from 'node:child_process';
import process from 'node:process';

const children = [];

function startProcess(label, args) {
  const child = spawn('npm', args, {
    stdio: 'inherit',
    env: process.env,
    shell: process.platform === 'win32'
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      console.log(`[${label}] exited with signal ${signal}`);
    } else if (code !== 0) {
      console.error(`[${label}] exited with code ${code}`);
      shutdown(code ?? 1);
    }
  });

  children.push(child);
  return child;
}

let shuttingDown = false;
function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (!child.killed) {
      child.kill('SIGTERM');
    }
  }
  setTimeout(() => process.exit(exitCode), 250);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

startProcess('server', ['--prefix', 'server', 'run', 'dev']);
startProcess('client', ['--prefix', 'client', 'run', 'dev']);
