import os from 'node:os'
import path from 'node:path'

// On Linux, "orca" is the screen reader, not the IDE.
export function orcaCommand(env = process.env, platform = process.platform) {
  return env.ORCA_CLI_COMMAND || (env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : platform === 'linux' ? 'orca-ide' : 'orca')
}

// Electron userData follows the OS configuration directory, not XDG_DATA_HOME.
export function orcaDir(home = os.homedir(), platform = process.platform, env = process.env) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'orca')
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'orca')
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'orca')
}
