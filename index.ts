import {
  definePluginEntry,
  type OpenClawPluginApi,
} from "openclaw/plugin-sdk/plugin-entry";

type CompactNotifyConfig = {
  enabled?: boolean;
  onlySlack?: boolean;
  minTokenCount?: number;
  minMessageCount?: number;
  suppressAfterIfBeforeNotSent?: boolean;
  beforeMessage?: string;
  afterMessage?: string;
};

type InternalCompactionHookEvent = {
  type: "session";
  action: "compact:before" | "compact:after";
  sessionKey: string;
  timestamp: Date;
  context: Record<string, unknown>;
  messages: string[];
};

type SharedState = {
  registeredApis: WeakSet<object>;
  beforeSentBySessionKey: Set<string>;
};

const SHARED_STATE_KEY = "__compactNotifySharedState";
const DEFAULT_BEFORE_MESSAGE = "Compacting recent context so I can keep going cleanly…";
const DEFAULT_AFTER_MESSAGE = "Compaction finished — continuing now.";

export default definePluginEntry({
  id: "compact-notify",
  name: "Compact Notify",
  description: "Sends user-visible notifications before and after session compaction.",
  register(api: OpenClawPluginApi) {
    const shared = getSharedState();
    if (api.registrationMode !== "full") return;
    if (shared.registeredApis.has(api as object)) return;
    shared.registeredApis.add(api as object);

    api.registerHook(
      "session:compact:before",
      async (event) => {
        await handleBeforeCompaction(api, shared, event as InternalCompactionHookEvent);
      },
      {
        name: "compact-notify-before",
        description: "Adds a user-visible notification when session compaction starts.",
      },
    );

    api.registerHook(
      "session:compact:after",
      async (event) => {
        await handleAfterCompaction(api, shared, event as InternalCompactionHookEvent);
      },
      {
        name: "compact-notify-after",
        description: "Adds a user-visible notification when session compaction finishes.",
      },
    );

    api.logger.info("compact-notify plugin registered");
  },
});

async function handleBeforeCompaction(
  api: OpenClawPluginApi,
  shared: SharedState,
  event: InternalCompactionHookEvent,
): Promise<void> {
  const config = resolveConfig(api.pluginConfig);
  if (!shouldNotify(config, event)) return;

  const template = config.beforeMessage;
  if (!template) return;

  const message = renderTemplate(template, buildTemplateValues(event));
  if (!message) return;

  event.messages.push(message);
  shared.beforeSentBySessionKey.add(event.sessionKey);
}

async function handleAfterCompaction(
  api: OpenClawPluginApi,
  shared: SharedState,
  event: InternalCompactionHookEvent,
): Promise<void> {
  const config = resolveConfig(api.pluginConfig);
  if (!shouldNotify(config, event)) return;

  const beforeWasSent = shared.beforeSentBySessionKey.has(event.sessionKey);
  shared.beforeSentBySessionKey.delete(event.sessionKey);

  if (config.suppressAfterIfBeforeNotSent !== false && !beforeWasSent) {
    return;
  }

  const template = config.afterMessage;
  if (!template) return;

  const message = renderTemplate(template, buildTemplateValues(event));
  if (!message) return;

  event.messages.push(message);
}

function resolveConfig(raw: Record<string, unknown> | undefined): Required<CompactNotifyConfig> {
  return {
    enabled: raw?.enabled !== false,
    onlySlack: raw?.onlySlack === true,
    minTokenCount: asNonNegativeInteger(raw?.minTokenCount) ?? 0,
    minMessageCount: asNonNegativeInteger(raw?.minMessageCount) ?? 0,
    suppressAfterIfBeforeNotSent: raw?.suppressAfterIfBeforeNotSent !== false,
    beforeMessage: resolveTemplate(raw?.beforeMessage, DEFAULT_BEFORE_MESSAGE),
    afterMessage: resolveTemplate(raw?.afterMessage, DEFAULT_AFTER_MESSAGE),
  };
}

function shouldNotify(config: Required<CompactNotifyConfig>, event: InternalCompactionHookEvent): boolean {
  if (!config.enabled) return false;
  if (config.onlySlack && !isSlackSession(event.sessionKey)) return false;

  const messageCount = resolveThresholdMessageCount(event.context);
  const tokenCount = resolveThresholdTokenCount(event.context);

  if (messageCount < config.minMessageCount) return false;
  if (tokenCount < config.minTokenCount) return false;
  return true;
}

function resolveThresholdMessageCount(context: Record<string, unknown>): number {
  return (
    asNonNegativeInteger(context.messageCountOriginal) ??
    resolveAfterCompactionOriginalMessageCount(context) ??
    asNonNegativeInteger(context.messageCount) ??
    0
  );
}

function resolveAfterCompactionOriginalMessageCount(context: Record<string, unknown>): number | undefined {
  const compactedCount = asNonNegativeInteger(context.compactedCount);
  const messageCount = asNonNegativeInteger(context.messageCount);
  if (compactedCount === undefined || messageCount === undefined) return undefined;
  return compactedCount + messageCount;
}

function resolveThresholdTokenCount(context: Record<string, unknown>): number {
  return (
    asNonNegativeInteger(context.tokenCountOriginal) ??
    asNonNegativeInteger(context.tokensBefore) ??
    asNonNegativeInteger(context.tokenCount) ??
    0
  );
}

function isSlackSession(sessionKey: string): boolean {
  return sessionKey.includes(":slack:");
}

function buildTemplateValues(event: InternalCompactionHookEvent): Record<string, string> {
  const values: Record<string, string> = {
    sessionKey: event.sessionKey,
    timestamp: event.timestamp.toISOString(),
  };

  for (const [key, value] of Object.entries(event.context)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      values[key] = String(value);
    }
  }

  const tokensBefore = asNonNegativeInteger(event.context.tokensBefore);
  const tokensAfter = asNonNegativeInteger(event.context.tokensAfter);
  if (tokensBefore !== undefined && tokensAfter !== undefined) {
    values.tokensSaved = String(Math.max(0, tokensBefore - tokensAfter));
  }

  return values;
}

function renderTemplate(template: string, values: Record<string, string>): string {
  const rendered = template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => {
    return values[key] ?? "";
  });
  return rendered.trim();
}

function resolveTemplate(value: unknown, fallback: string): string {
  if (value === "") return "";
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function asNonNegativeInteger(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.floor(value));
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : undefined;
  }
  return undefined;
}

function getSharedState(): SharedState {
  const scope = globalThis as typeof globalThis & {
    [SHARED_STATE_KEY]?: SharedState;
  };

  if (!scope[SHARED_STATE_KEY]) {
    scope[SHARED_STATE_KEY] = {
      registeredApis: new WeakSet(),
      beforeSentBySessionKey: new Set(),
    };
  }

  return scope[SHARED_STATE_KEY]!;
}

export const __testing = {
  buildTemplateValues,
  renderTemplate,
  resolveConfig,
  shouldNotify,
};
