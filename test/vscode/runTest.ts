import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

/**
 * Downloads VS Code (cached in .vscode-test/), then runs test/vscode/suite inside a real
 * extension host, on a temporary workspace folder.
 */
async function main(): Promise<void> {
  const extensionDevelopmentPath = path.resolve(__dirname, '../../..');
  const extensionTestsPath = path.resolve(__dirname, './suite/index');
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cursorsftp-ws-'));
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cursorsftp-ud-'));
  try {
    await runTests({
      version: process.env.VSCODE_TEST_VERSION ?? 'stable',
      extensionDevelopmentPath,
      extensionTestsPath,
      launchArgs: [workspace, '--disable-extensions', '--disable-workspace-trust', `--user-data-dir=${userData}`],
    });
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Échec des tests dans VS Code :', err);
  process.exit(1);
});
