/** Incremental server-sent-events reader for streaming provider responses. */

/**
 * Yield data payloads of server-sent-event frames from a byte stream.
 * Lines are buffered across chunk boundaries; comments and non-data fields are
 * ignored; multiple data lines in one frame are joined with a newline.
 */
export async function* sseDataFrames(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  const consume = (line: string): string | null => {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (trimmed.length === 0) {
      if (dataLines.length === 0) return null;
      const frame = dataLines.join('\n');
      dataLines = [];
      return frame;
    }
    if (trimmed.startsWith('data:')) {
      const value = trimmed.slice(5);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
    return null;
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      for (;;) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const frame = consume(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        if (frame !== null) yield frame;
      }
      if (done) break;
    }
    if (buffer.length > 0) {
      const frame = consume(buffer);
      if (frame !== null) yield frame;
    }
    if (dataLines.length > 0) yield dataLines.join('\n');
  } finally {
    await reader.cancel();
  }
}
