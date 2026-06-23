// readStdin 健壮性契约：永远 resolve 成已读到的字符串（data→end 或 error 终止都 resolve），绝不 reject、绝不
// 带外抛、绝不 hang。`stream` 默认 process.stdin、可注入（仅为可测；四钩子无参调用行为不变）。
export function readStdin(stream = process.stdin) {
  return new Promise((resolve) => {
    let data = ''
    stream.on('data', (c) => { data += c })
    stream.on('end', () => resolve(data))
    // stdin 'error'（EPIPE/EIO/WSL2 fd 异常/父进程读 stdin 中途被 kill）→ resolve 已读到的（通常为 ''）。
    // 关键——EventEmitter 对**无监听**的 'error' 会带外 rethrow 成 uncaughtException：它不在 await 的同步栈、
    // promise 也永不 settle → 调用方的 try/catch **抓不到** → 钩子崩 exit 1。挂此监听把带外 throw 收敛为正常
    // 返回，交调用方按空/部分输入优雅退出（各钩子 `(await readStdin())||'{}'` → {} → `if(!sid) process.exit(0)`）。
    stream.on('error', () => resolve(data))
  })
}

