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
        if (index >= 0 && (index < cut || (index === cut && matched > 0 && secret.length > matched))) {
          cut = index;
          matched = secret.length;
        }
        // A full occurrence is already the earliest possible start for this secret.
        if (final || index >= 0) continue;
        let i = pending.indexOf(secret[0]!, Math.max(0, pending.length - secret.length + 1));
        // At the same offset, defer a shorter complete match until the longer prefix resolves.
        while (i >= 0 && i <= cut) {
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

// For diagnostics and global events only. Validated Vision payloads must remain byte-exact.
export function omitImageData(text: string): string {
  return text.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, "[IMAGE_DATA_OMITTED]");
}

export function redactText(text: string, secrets: Iterable<string>): string {
  for (const value of [...new Set(secrets)].filter(Boolean).sort((a,b) => b.length - a.length)) {
    text = text.replaceAll(value, "[REDACTED]");
  }
  return text;
}

export function redactNumber(value: number, secrets: readonly string[]) {
  return secrets.includes(String(value)) ? "[REDACTED]" : value;
}

export function snapshotToolInput(value: unknown, secrets: readonly string[], ancestors = new Set<object>()): unknown {
  if (typeof value === "bigint") value = value.toString();
  if (value instanceof Date) value = value.toJSON();
  if (typeof value === "string") return redactText(value,secrets);
  if (typeof value === "number") return Number.isFinite(value) ? redactNumber(value, secrets) : null;
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) return "[Circular]";

  // Track the current path only. A shared child in two branches is not a cycle.
  ancestors.add(value);
  const result = Array.isArray(value)
    ? Array.from(value, item => snapshotToolInput(item, secrets, ancestors) ?? null)
    : Object.fromEntries(Object.entries(value)
        .map(([key, item]) => [redactText(key,secrets), snapshotToolInput(item, secrets, ancestors)])
        .filter(([, item]) => item !== undefined));
  ancestors.delete(value);
  return result;
}

// Mask decoded text, never the serialized delimiters, keys, counters or opaque identifiers.
export function redactToolOutput(output: string, secrets: RedactionValues): string {
  if (("size" in secrets ? secrets.size : secrets.length) === 0) return output;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch (error) {
    if (error instanceof SyntaxError) return redactText(output,secrets);
    throw error;
  }
  return JSON.stringify(parsed, (key, value) => {
    if (typeof value !== "string") return value;
    if (/^(?:id|uuid|(?:session|parentSession|leadSession|worker|run|cancelledRun|message|card)Id)$/.test(key)) return value;
    return redactText(value,secrets);
  });
}

export function redactToolFields<T extends { id: string; name: string; input?: unknown; output?: string }>(
  tool: T, secrets: readonly string[],
): T {
  return {
    ...tool,
    id: redactText(tool.id, secrets),
    name: redactText(tool.name, secrets),
    ...("input" in tool && {input:snapshotToolInput(tool.input, secrets) ?? null}),
    ...(typeof tool.output === "string" && {output:redactToolOutput(tool.output, secrets)}),
  };
}

// Registering a user-named provider must not exempt its ID from filtering.
const builtinBackends = new Set([
  "local:harness", "cli:agy", "cli:codex", "api:deepseek", "api:openai", "acp:agy", "acp:dsh", "acp:codex",
]);
export function sensitiveBackendId(id: string, values: readonly string[]) {
  if (builtinBackends.has(id)) return values.includes(id);
  // A match wholly inside the protocol prefix is fixed. Matches crossing
  // the colon or repeated in the user-defined suffix are sensitive.
  const prefixLength = /^(api|acp):/.test(id) ? 4 : 0;
  return values.some(value => {
    const index = id.lastIndexOf(value);
    return value.length > 0 && index >= 0 && index + value.length > prefixLength;
  });
}

// Matches confined to a backend ID or model name follow their own rules.
// Check every occurrence that overlaps either colon, including partial matches.
export function secretAtModelSeparator(spec: string, values: readonly string[]) {
  const separator = spec.indexOf("::");
  if (separator < 0) return false;
  return values.some(value => {
    if (!value.includes(":")) return false;
    const start = spec.indexOf(value, Math.max(0, separator - value.length + 1));
    return start !== -1 && start < separator + 2;
  });
}

export function publicBackendId(id: string, values: readonly string[], hasBackend: (id: string) => boolean) {
  if (/^(api|acp):/.test(id) && sensitiveBackendId(id, values)) return redactText(id, values);
  return hasBackend(id) && !values.includes(id) ? id : redactText(id, values);
}
