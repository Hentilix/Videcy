// A live Set lets all stages see newly configured secrets without resetting pending spans.
type RedactionValues = readonly string[] | ReadonlySet<string>;

// Hold only a suffix that can still become a secret. Preserve the original
// channel of safe spans when a match (or a false prefix) crosses writes.
export function createStreamRedactor<T extends string>(
  secrets: RedactionValues,
  emit: (channel: T, text: string) => void,
) {
  const spans: Array<{ channel: T; text: string }> = [];
  let pending = "";

  function consume(length: number, hide = false) {
    if (hide) emit(spans[0]!.channel, "[REDACTED]");
    pending = pending.slice(length);
    while (length > 0) {
      const span = spans[0]!;
      const count = Math.min(length, span.text.length);
      if (!hide) emit(span.channel, span.text.slice(0, count));
      if (count === span.text.length) spans.shift();
      else span.text = span.text.slice(count);
      length -= count;
    }
  }

  function write(channel: T, text: string) {
    if (!text) return;
    if (("size" in secrets ? secrets.size : secrets.length) === 0) return emit(channel, text);
    spans.push({ channel, text });
    pending += text;
    drain(false);
  }

  function drain(final: boolean) {
    while (pending) {
      let cut = pending.length;
      let matched = 0;
      for (const secret of secrets) {
        const index = pending.indexOf(secret);
        if (index >= 0 && (index < cut || (index === cut && secret.length > matched))) {
          cut = index;
          matched = secret.length;
        }
        // A full occurrence is already the earliest possible start for this secret.
        if (final || index >= 0) continue;
        let i = pending.indexOf(secret[0]!, Math.max(0, pending.length - secret.length + 1));
        while (i >= 0 && i < cut) {
          if (secret.startsWith(pending.slice(i))) {
            cut = i;
            matched = 0;
            break;
          }
          i = pending.indexOf(secret[0]!, i + 1);
        }
      }
      consume(cut);
      if (!matched) break;
      consume(matched, true);
    }
  }

  return {
    write,
    flush: () => drain(true),
    get hasPending() {
      return pending.length > 0;
    },
  };
}

type Delta = "thinking_delta" | "text_delta";

// Check wire order as well as each logical stream (reasoning and text can interleave).
export function createDeltaRedactor(secrets: RedactionValues, emit: (type: Delta, text: string) => void) {
  // Channel buffers can release text in a different order from the wire.
  const merged = createStreamRedactor<Delta>(secrets, emit);
  const channels = {
    text_delta: createStreamRedactor(secrets, merged.write),
    thinking_delta: createStreamRedactor(secrets, merged.write),
  };
  const wire = createStreamRedactor<Delta>(secrets, (type, text) => channels[type].write(type, text));
  return {
    write(type: Delta, text: string) {
      if (channels[type].hasPending) wire.flush();
      wire.write(type, text);
    },
    flush() {
      wire.flush();
      channels.thinking_delta.flush();
      channels.text_delta.flush();
      merged.flush();
    },
  };
}
