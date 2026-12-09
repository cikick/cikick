const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export interface LoaderOptions {
  stream?: Pick<NodeJS.WriteStream, 'write' | 'isTTY'>;
}

/**
 * Show a spinner with `text` on stderr while `fn` runs. Only animates on a TTY (never in CI, pipes, `--json`
 * consumers or tests), and always clears its line before `fn`'s result is printed on stdout.
 */
export async function withLoader<T>(text: string, fn: () => Promise<T>, opts: LoaderOptions = {}): Promise<T> {
  const stream = opts.stream ?? process.stderr;
  if (!stream.isTTY) return fn();
  let i = 0;
  const draw = () => stream.write(`\r\x1b[2K${FRAMES[i++ % FRAMES.length]} ${text}`);
  stream.write('\x1b[?25l');
  draw();
  const timer = setInterval(draw, 80);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    stream.write('\r\x1b[2K\x1b[?25h');
  }
}
