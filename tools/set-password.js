/**
 * Set or change the password for AAA_AUTH_PROVIDER=password.
 *
 *   npm run set-password
 *
 * Prompts twice without echoing. With no terminal (e.g. piped in by a
 * provisioning script) it reads a single line from stdin instead.
 * Changing the password signs out every device.
 */
import readline from 'node:readline';

import { setPassword, PASSWORD_FILE } from '../lib/auth/password.js';

function askHidden(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    // Suppress echo: print the prompt once, swallow everything typed after it.
    rl._writeToOutput = (text) => {
      if (text.startsWith(prompt)) rl.output.write(prompt);
    };
    rl.question(prompt, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

async function readStdinLine() {
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data.split(/\r?\n/)[0];
}

async function main() {
  let password;
  if (process.stdin.isTTY) {
    password = await askHidden('New password: ');
    const again = await askHidden('Repeat it: ');
    if (password !== again) throw new Error('The two entries did not match. Nothing changed.');
  } else {
    password = await readStdinLine();
  }
  await setPassword(password);
  console.log(`Password saved to ${PASSWORD_FILE}. Every existing session has been signed out.`);
  console.log('Restart the server if it is running with a different provider configured.');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
