import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixtureServer } from './fixture-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(__dirname, '..', 'cli.js');

async function runSmoke(): Promise<void> {
  const fixture = await startFixtureServer();
  try {
    const exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [cliPath, fixture.url, '--headless', '--seed', '424242', '--persona', 'raccoon'],
        { stdio: 'inherit' },
      );
      child.once('error', reject);
      child.once('exit', (code) => resolve(code ?? 1));
    });
    if (exitCode !== 0) {
      process.exitCode = exitCode;
    }
  } finally {
    await fixture.close();
  }
}

void runSmoke();
