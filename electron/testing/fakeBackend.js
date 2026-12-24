// Stands in for the PyInstaller backend in main.test.js. FAKE_MODE picks
// what it does; PORT is the port main.js chose for it.
const http = require('http')

const mode = process.env.FAKE_MODE

if (mode === 'crash-at-start') {
  process.stdout.write('\u001b[32mINFO\u001b[0m:     Started server process\n')
  process.stderr.write(
    'Traceback (most recent call last):\n' +
      '  File "fisheye_ui/app.py", line 12, in <module>\n' +
      '    import torch\n' +
      'ImportError: DLL load failed while importing _C: The specified module could not be found.\n'
  )
  process.exit(1)
}

const server = http.createServer((req, res) => {
  // Accepts the connection and never answers, like a backend stuck while
  // it starts.
  if (mode === 'silent' || mode === 'silent-then-crash') return
  if (req.url === '/health') {
    res.writeHead(200)
    res.end('ok')
    return
  }
  if (req.url === '/crash') {
    res.end('bye')
    process.stderr.write('RuntimeError: CUDA error: out of memory\nFatal Python error: Aborted\n')
    setTimeout(() => process.kill(process.pid, 'SIGKILL'), 50)
    return
  }
  res.writeHead(200)
  res.end('page')
})

server.listen(Number(process.env.PORT), '127.0.0.1', () => {
  process.stdout.write(`INFO:     Uvicorn running on http://127.0.0.1:${process.env.PORT}\n`)
})

if (mode === 'silent-then-crash') {
  setTimeout(() => {
    process.stderr.write(
      'Traceback (most recent call last):\n' +
        '  File "fisheye_ui/app.py", line 12, in <module>\n' +
        '    import torch\n' +
        'OSError: [WinError 1455] The paging file is too small for this operation to complete.\n'
    )
    process.exit(1)
  }, 600)
}
