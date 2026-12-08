import type {
  ExtensionAPI,
  ProviderConfig,
  ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";
import type { ThinkingLevelMap } from "@earendil-works/pi-ai/providers/model-schema";
import { typesafeSystemOneApi } from "@earendil-works/pi-ai/api/typesafe-system-one.lazy";
import fs from "fs";
import path from "path";
import os from "os";

const CONFIG_PATH = path.join(os.homedir(), ".pi", "agent", "lmstudio.json");
const DEFAULT_LM_STUDIO_URL = "http://127.0.0.1:1234";
const PROVIDER_PREFIX = "lmstudio";

interface ServerEntry {
  name: string;
  url: string;
  token?: string;
}

interface Config {
  url?: string;
  urls?: ServerEntry[];
}

/** A single server to register: a provider name paired with its resolved base URL. */
interface Server {
  providerName: string;
  url: string;
  token?: string;
}

function resolveValue(value: string): string {
  if (value.startsWith("$")) {
    const envKey = value.slice(1);
    return process.env[envKey] ?? value;
  }
  return value;
}

function getConfig(): Config {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf-8"));
    }
  } catch (error) {
    console.error(`Failed to read LM Studio config at ${CONFIG_PATH}:`, error);
  }
  return { url: DEFAULT_LM_STUDIO_URL };
}

/**
 * Resolve the list of servers to register from the config.
 *
 * - `urls` (non-empty) wins: one provider per entry, named `lmstudio/<name>`.
 *   If `url` is also present it is ignored (warn).
 * - `url` only: a single bare `lmstudio` provider.
 * - Empty `urls` or neither key: the default URL as a bare `lmstudio` provider.
 *
 * Validation never throws — bad entries are skipped with a warning.
 */
function resolveServers(): Server[] {
  const config = getConfig();

  if (Array.isArray(config.urls) && config.urls.length > 0) {
    if (config.url) {
      console.error(
        "LM Studio config has both 'url' and 'urls'; ignoring 'url'.",
      );
    }
    const servers: Server[] = [];
    const seen = new Set<string>();
    for (const entry of config.urls) {
      if (!entry || !entry.name || !entry.url) {
        console.error(
          "LM Studio config 'urls' entry missing 'name' or 'url'; skipping:",
          entry,
        );
        continue;
      }
      const providerName = `${PROVIDER_PREFIX}/${entry.name}`;
      if (seen.has(providerName)) {
        console.error(
          `LM Studio config has duplicate server name '${entry.name}'; last one wins.`,
        );
      }
      seen.add(providerName);
      // Re-registering the same provider name overwrites, so keep the last entry.
      const existing = servers.findIndex(
        (s) => s.providerName === providerName,
      );
      const server = {
        providerName,
        url: resolveValue(entry.url),
        token: entry.token ? resolveValue(entry.token) : undefined,
      };
      if (existing !== -1) servers[existing] = server;
      else servers.push(server);
    }
    return servers;
  }

  const url = resolveValue(config.url || DEFAULT_LM_STUDIO_URL);
  return [{ providerName: PROVIDER_PREFIX, url }];
}

interface LMStudioLoadedInstance {
  id: string;
  config: {
    context_length: number;
    eval_batch_size: number;
    flash_attention: boolean;
    num_experts: number;
    offload_kv_cache_to_gpu: boolean;
  };
}

interface LMStudioModel {
  type: string;
  publisher: string;
  key: string;
  display_name: string;
  architecture?: string;
  decision_type?: string;
  has_vision_adapter?: boolean;
  quantization?: {
    name: string;
    bits_per_weight: number;
  };
  size_bytes: number;
  params_string: string | null;
  loaded_instances: LMStudioLoadedInstance[];
  max_context_length: number;
  format: string;
  capabilities?: {
    vision?: boolean;
    trained_for_tool_use?: boolean;
    reasoning?: {
      allowed_options: string[];
      default: string;
    };
  };
  description?: string | null;
  variants: string[];
  selected_variant: string;
}

interface LMStudioResponse {
  models: LMStudioModel[];
}

/**
 * Helper to map LMStudioModel to Pi's model format
 */
function mapModels(
  models: LMStudioModel[],
  providerName: string,
): ProviderModelConfig[] {
  return models.map((m) => {
    const isDecision = m.type === "decision";
    const thinkingLevelMap: any = {
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: null,
      xhigh: null,
      max: null,
    };

    if (m.capabilities?.reasoning !== undefined) {
      for (const option of m.capabilities.reasoning.allowed_options ?? []) {
        const level = option === "on" ? "max" : option;

        if (
          typeof level === "string" &&
          Object.prototype.hasOwnProperty.call(thinkingLevelMap, level)
        ) {
          thinkingLevelMap[level as keyof ThinkingLevelMap] = level;
        }
      }
    }

    return {
      id: m.key,
      type: isDecision ? "classifier" : "chat",
      api: isDecision ? "typesafe-system-one" : undefined,
      name: m.display_name,
      reasoning: m.capabilities?.reasoning !== undefined,
      thinkingLevelMap:
        m.capabilities?.reasoning !== undefined ? thinkingLevelMap : undefined,
      provider: providerName,
      input:
        m.capabilities?.vision || m.has_vision_adapter
          ? ["text", "image"]
          : ["text"],
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
      },
      contextWindow:
        m.loaded_instances[0]?.config.context_length ?? m.max_context_length,
      maxTokens: m.max_context_length,
    };
  });
}

/**
 * Fetch models from an LM Studio endpoint
 */
async function fetchModels(
  url: string,
  providerName: string,
  token?: string,
): Promise<ProviderModelConfig[]> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5000);

  const headers: Record<string, string> = {};

  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  try {
    const response = await fetch(`${url}/api/v1/models`, {
      signal: controller.signal,
      headers,
    });

    if (!response.ok) {
      throw new Error(`LM Studio HTTP status: ${response.status}`);
    }

    const data: LMStudioResponse = await response.json();

    const supportedModels = (data.models || []).filter(
      (m) => m.type === "llm" || m.type === "decision",
    );

    return mapModels(supportedModels, providerName);
  } catch (error: any) {
    if (error.name === "AbortError") {
      throw new Error("LM Studio request timed out");
    }

    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

export default async function (pi: ExtensionAPI) {
  // Provider names registered in the previous cycle, so drops can be reconciled.
  let registered = new Set<string>();

  /**
   * Fetch every configured server in parallel and reconcile providers:
   * reachable servers register (skip-until-reachable), and any server that
   * was registered before but is now unreachable or gone from config is
   * unregistered.
   */
  async function syncProviders() {
    const servers = resolveServers();
    const results = await Promise.allSettled(
      servers.map(async (s) => ({
        server: s,
        models: await fetchModels(s.url, s.providerName, s.token),
      })),
    );

    const nowRegistered = new Set<string>();
    for (const result of results) {
      if (result.status !== "fulfilled") continue;
      const { server, models } = result.value;
      const chatModels = models.filter((model) => model.type === "chat");
      const classifierModels = models.filter(
        (model) => model.type === "classifier",
      );

      const providerConfig: ProviderConfig = {
        baseUrl: `${server.url}/v1/`,
        api: "openai-completions",
        models: chatModels,
      };
      const providerConfigClassifier: ProviderConfig = {
        baseUrl: `${server.url}/v1/`,
        api: "typesafe-system-one",
        classifiers: {
          "typesafe-system-one": typesafeSystemOneApi(),
        },
        models: classifierModels,
      };

      if (server.token) {
        providerConfig.apiKey = server.token;
        providerConfig.authHeader = true;
        providerConfigClassifier.apiKey = server.token;
        providerConfigClassifier.authHeader = true;
      } else {
        providerConfig.apiKey = "lmstudio";
        providerConfigClassifier.apiKey = "lmstudio";
      }

      if (chatModels.length > 0) {
        pi.registerProvider(server.providerName, providerConfig);
        nowRegistered.add(server.providerName);
      }
      if (classifierModels.length > 0) {
        pi.registerProvider(
          server.providerName + "-decision",
          providerConfigClassifier,
        );
        nowRegistered.add(server.providerName + "-decision");
      }
    }

    // Unregister providers that were up last cycle but dropped or disappeared.
    for (const name of registered) {
      if (!nowRegistered.has(name)) {
        pi.unregisterProvider(name);
      }
    }
    registered = nowRegistered;
  }

  await syncProviders();

  let fetchedThisCycle = false;

  pi.on("agent_start", async () => {
    fetchedThisCycle = false;
  });

  pi.on("message_end", async (event, _ctx) => {
    if (event.message.role === "assistant" && !fetchedThisCycle) {
      fetchedThisCycle = true;
      await syncProviders();
    }
  });
}
