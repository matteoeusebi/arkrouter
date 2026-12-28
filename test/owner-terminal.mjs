// Test preload: the spawned command line sees a process list of a shell in Terminal.app, as when
// the owner types the command, whatever runs the tests.
import { localHost } from '../src/core/model-availability.mjs'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'

localHost.installedAgents = async () => ['codex']
const TERMINAL = '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'
const realExecFile = childProcess.execFile
childProcess.execFile = function execFile(bin, args, ...rest) {
  if (bin !== '/bin/ps' && bin !== '/usr/sbin/lsof') return realExecFile.call(this, bin, args, ...rest)
  const done = rest.find((value) => typeof value === 'function')
  const stdout = bin === '/usr/sbin/lsof'
    ? `p9002\nftxt\nn/bin/zsh\np9001\nftxt\nn${TERMINAL}\n`
    : args.includes('-E')
      ? '  9002 /bin/zsh -l\n'
      : `${process.pid} 9002 501 node\n  9002 9001 501 /bin/zsh\n  9001 1 501 ${TERMINAL}\n`
  queueMicrotask(() => done(null, stdout, ''))
}
syncBuiltinESMExports()
