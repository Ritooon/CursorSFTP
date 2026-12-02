import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { utils } from 'ssh2';
import * as vscode from 'vscode';
import { fingerprintOf } from '../../../src/core/sftpConnection';
import { generateKeyPair, TestSftpServer } from '../../helpers/sftpServer';

const EXTENSION_ID = 'ritooon.cursorsftp';

async function waitFor(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Délai dépassé en attendant : ${what}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('CursorSFTP dans VS Code', () => {
  let folder: vscode.WorkspaceFolder;
  let server: TestSftpServer;
  let remote: string;

  before(async () => {
    folder = vscode.workspace.workspaceFolders![0];
    remote = fs.mkdtempSync(path.join(os.tmpdir(), 'cursorsftp-remote-'));
    const keys = generateKeyPair();
    const keyFile = path.join(os.tmpdir(), `cursorsftp-key-${process.pid}`);
    fs.writeFileSync(keyFile, keys.private, { mode: 0o600 });
    server = new TestSftpServer({ root: remote, username: 'deploy', authorizedKey: keys.public });
    await server.listen();
    const parsed = utils.parseKey(server.hostKey.public);
    if (parsed instanceof Error || Array.isArray(parsed)) {
      throw new Error('clé du serveur illisible');
    }
    const config = vscode.workspace.getConfiguration('CursorSFTP', folder.uri);
    const target = vscode.ConfigurationTarget.WorkspaceFolder;
    // Key-based auth + pinned fingerprint: no prompt is needed, so the flow can run unattended.
    await config.update('host', '127.0.0.1', target);
    await config.update('port', server.port, target);
    await config.update('username', 'deploy', target);
    await config.update('remotePath', '/www', target);
    await config.update('privateKeyPath', keyFile, target);
    await config.update('hostFingerprint', fingerprintOf(parsed.getPublicSSH()), target);
    await config.update('confirmWorkspaceUpload', false, target);
    await config.update('uploadMode', 'onSave', target);
  });

  after(async () => {
    await server?.close();
    fs.rmSync(remote, { recursive: true, force: true });
  });

  it("s'active et déclare ses commandes", async () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(ext, 'extension introuvable');
    await ext.activate();
    const commands = await vscode.commands.getCommands(true);
    for (const id of ['uploadWorkspace', 'uploadActiveFile', 'testConnection', 'setPassword', 'setPassphrase', 'clearSecrets', 'disconnect', 'showMenu']) {
      assert.ok(commands.includes(`CursorSFTP.${id}`), `commande manquante : CursorSFTP.${id}`);
    }
  });

  it('expose ses réglages avec les bonnes valeurs par défaut', () => {
    const inspect = vscode.workspace.getConfiguration('CursorSFTP').inspect<string[]>('ignore');
    assert.deepStrictEqual(inspect?.defaultValue, ['.git', '.svn', '.hg', 'node_modules', '.vscode', '.DS_Store']);
    assert.strictEqual(vscode.workspace.getConfiguration('CursorSFTP').inspect('port')?.defaultValue, 22);
  });

  it('envoie un fichier à la sauvegarde (mode onSave)', async () => {
    const file = vscode.Uri.joinPath(folder.uri, 'src', 'page.html');
    await vscode.workspace.fs.writeFile(file, Buffer.from('<p>v0</p>'));
    const doc = await vscode.workspace.openTextDocument(file);
    const editor = await vscode.window.showTextDocument(doc);
    await editor.edit((b) => b.replace(new vscode.Range(0, 0, doc.lineCount, 0), '<p>v1</p>'));
    await doc.save();
    const remoteFile = path.join(remote, 'www', 'src', 'page.html');
    await waitFor(() => fs.existsSync(remoteFile) && fs.readFileSync(remoteFile, 'utf8') === '<p>v1</p>', 'fichier envoyé à la sauvegarde');
  });

  it("n'envoie rien à la sauvegarde en mode never", async () => {
    await vscode.workspace.getConfiguration('CursorSFTP', folder.uri).update('uploadMode', 'never', vscode.ConfigurationTarget.WorkspaceFolder);
    const file = vscode.Uri.joinPath(folder.uri, 'never.txt');
    await vscode.workspace.fs.writeFile(file, Buffer.from('a'));
    const doc = await vscode.workspace.openTextDocument(file);
    const editor = await vscode.window.showTextDocument(doc);
    await editor.edit((b) => b.insert(new vscode.Position(0, 0), 'b'));
    await doc.save();
    await new Promise((r) => setTimeout(r, 1000));
    assert.ok(!fs.existsSync(path.join(remote, 'www', 'never.txt')));
    await vscode.workspace.getConfiguration('CursorSFTP', folder.uri).update('uploadMode', 'onSave', vscode.ConfigurationTarget.WorkspaceFolder);
  });

  it('envoie tout le workspace en respectant les chemins ignorés', async () => {
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(folder.uri, 'a', 'b', 'deep.txt'), Buffer.from('deep'));
    await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(folder.uri, 'node_modules', 'x.js'), Buffer.from('x'));
    await vscode.commands.executeCommand('CursorSFTP.uploadWorkspace', folder);
    assert.strictEqual(fs.readFileSync(path.join(remote, 'www', 'a', 'b', 'deep.txt'), 'utf8'), 'deep');
    assert.ok(fs.existsSync(path.join(remote, 'www', 'never.txt')));
    assert.ok(!fs.existsSync(path.join(remote, 'www', 'node_modules')));
    assert.ok(!fs.existsSync(path.join(remote, 'www', '.vscode')), '.vscode est ignoré par défaut');
  });
});
