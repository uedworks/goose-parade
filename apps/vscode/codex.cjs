const { matchesRequest } = require('./request-files.cjs');

const extensionId = 'openai.chatgpt';

const attachCommand = 'chatgpt.addFileToThread';

async function prepareAttachment(vscode, isCurrent) {
  if (!isCurrent()) return 'cancelled';
  const extension = vscode.extensions.getExtension(extensionId);
  if (!extension) return 'unavailable';
  try {
    await extension.activate();
    if (!isCurrent()) return 'cancelled';
    const commands = await vscode.commands.getCommands(true);
    if (!isCurrent()) return 'cancelled';
    return commands.includes(attachCommand) ? 'ready' : 'unavailable';
  } catch { return 'unavailable'; }
}

// Pass the saved request explicitly. Never use the active editor as an attachment.
async function attachSqlRequest(vscode, request, text, isCurrent) {
  if (!isCurrent()) return 'cancelled';
  const uri = vscode.Uri.file(request.path);
  if (!await matchesRequest(request, text)) return 'failed';
  if (!isCurrent()) return 'cancelled';
  if (vscode.workspace.textDocuments.some((doc) => doc.isDirty && doc.uri.toString() === uri.toString())) return 'failed';
  await vscode.commands.executeCommand(attachCommand, uri);
  return 'attached';
}

module.exports = { id: 'codex', label: 'Codex', extensionId, prepareAttachment, attachSqlRequest };
