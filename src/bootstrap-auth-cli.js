import dotenv from 'dotenv';
import { bootstrapCredentialsWithPlaywright } from './auth-bootstrap.js';

dotenv.config();

function parseArg(flag, fallback) {
  const index = process.argv.indexOf(flag);
  if (index === -1 || index === process.argv.length - 1) {
    return fallback;
  }
  return process.argv[index + 1];
}

function hasFlag(flag) {
  return process.argv.includes(flag);
}

async function main() {
  const mode = parseArg('--mode', 'manual');
  const email = parseArg('--email', process.env.GOOGLE_EMAIL || '');
  const password = parseArg('--password', process.env.GOOGLE_PASSWORD || '');
  const timeoutMs = Number(parseArg('--timeout-ms', '240000'));
  const headless = hasFlag('--headless');

  try {
    const result = await bootstrapCredentialsWithPlaywright({
      mode,
      email,
      password,
      headless,
      timeoutMs
    });
    console.log('Bootstrap successful:', result);
  } catch (error) {
    console.error('Bootstrap failed:', error?.message || error);
    process.exitCode = 1;
  }
}

main();

