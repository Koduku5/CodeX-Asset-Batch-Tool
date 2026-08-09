import { spawn as nodeSpawn } from 'node:child_process';

const fallbackKill = (child, signal) => {
  if (!child || typeof child.kill !== 'function') return;
  return child.kill(signal);
};

export const waitForProcessTreeTermination = (value) => {
  if (value && typeof value.then === 'function') {
    return Promise.resolve(value).catch(() => {});
  }
  if (value && typeof value.once === 'function') {
    return new Promise((resolveWait) => {
      let done = false;
      const complete = () => {
        if (done) return;
        done = true;
        resolveWait();
      };
      value.once('close', complete);
      value.once('error', complete);
    });
  }
  return Promise.resolve();
};

export const createProcessTreeTerminator = ({
  platform = process.platform,
  spawnImpl = nodeSpawn,
  killImpl = process.kill
} = {}) => {
  if (typeof spawnImpl !== 'function' || typeof killImpl !== 'function') {
    throw new TypeError('process tree termination dependencies must be functions');
  }
  return (child, { force = false } = {}) => {
    const signal = force ? 'SIGKILL' : 'SIGTERM';
    const pid = child?.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      fallbackKill(child, signal);
      return;
    }
    if (platform === 'win32') {
      const argumentsList = ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])];
      try {
        const killer = spawnImpl('taskkill.exe', argumentsList, {
          windowsHide: true,
          shell: false,
          stdio: 'ignore'
        });
        killer?.once?.('error', () => {
          try {
            fallbackKill(child, signal);
          } catch {
            // The target may have exited before taskkill startup failed.
          }
        });
        killer?.unref?.();
        return killer;
      } catch {
        return fallbackKill(child, signal);
      }
    }
    try {
      return killImpl(-pid, signal);
    } catch {
      return fallbackKill(child, signal);
    }
  };
};

export const terminateProcessTree = createProcessTreeTerminator();
