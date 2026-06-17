export function readStdin() {
  return new Promise((resolve) => {
    let data = ''
    process.stdin.on('data', (c) => { data += c })
    process.stdin.on('end', () => resolve(data))
  })
}
