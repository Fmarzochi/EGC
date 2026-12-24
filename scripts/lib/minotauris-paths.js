'use strict';

const path = require('node:path');

// Minotauris keeps its data in one folder per operating system
// (minotauris.app/docs/runtime, read on 2026-12-24): ~/Library/Application
// Support on macOS, %LOCALAPPDATA% on Windows and $XDG_DATA_HOME, by default
// ~/.local/share, elsewhere, each with app.minotauris.desktop inside, and
// the MCP servers in runtime/mcp.json under it. A relative value of either
// variable is ignored, as the XDG specification asks, and the default is
// used instead.
const MINOTAURIS_APP_FOLDER = 'app.minotauris.desktop';

function absoluteOrNull(value) {
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : null;
}

function resolveMinotaurisDataDir(homeDir, { platform = process.platform, env = process.env } = {}) {
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', MINOTAURIS_APP_FOLDER);
  }
  if (platform === 'win32') {
    const localAppData = absoluteOrNull(env.LOCALAPPDATA) || path.join(homeDir, 'AppData', 'Local');
    return path.join(localAppData, MINOTAURIS_APP_FOLDER);
  }
  const dataHome = absoluteOrNull(env.XDG_DATA_HOME) || path.join(homeDir, '.local', 'share');
  return path.join(dataHome, MINOTAURIS_APP_FOLDER);
}

function resolveMinotaurisMcpPath(homeDir, options) {
  return path.join(resolveMinotaurisDataDir(homeDir, options), 'runtime', 'mcp.json');
}

module.exports = {
  MINOTAURIS_APP_FOLDER,
  resolveMinotaurisDataDir,
  resolveMinotaurisMcpPath,
};
