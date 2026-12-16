import type { StreamFn } from "@earendil-works/pi-agent-core";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
  fauxAssistantMessage,
  fauxProvider,
  type FauxProviderHandle,
  type Model,
  type MutableModels,
} from "@earendil-works/pi-ai";

export class ModelNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelNotConfiguredError";
  }
}

export interface ModelRef {
  provider?: string;
  model?: string;
}

/**
 * ModelRegistry owns the pi-ai provider collection.
 *
 * Real usage registers every built-in provider (auth comes from environment
 * variables such as ANTHROPIC_API_KEY). Tests and `--mock` mode additionally
 * register the deterministic faux provider so the full agent loop runs
 * without any network access.
 */
export class ModelRegistry {
  readonly models: MutableModels;
  private mock?: FauxProviderHandle;
  private outputCap?: number;

  constructor() {
    this.models = builtinModels();
    this.registerDashScopeProvider();
  }

  /**
   * Register Alibaba Cloud Bailian (DashScope) OpenAI-compatible provider so
   * users can run `qwen-plus` / `qwen-max` / `qwen3-coder-plus` directly with
   * `DASHSCOPE_API_KEY`.
   */
  private registerDashScopeProvider(): void {
    const base = this.models.getProvider("qwen-token-plan-cn") ?? this.models.getProvider("deepseek");
    if (!base) return;

    const baseUrl =
      process.env.DASHSCOPE_BASE_URL?.trim() || "https://dashscope.aliyuncs.com/compatible-mode/v1";
    const compat = {
      thinkingFormat: "qwen" as const,
      supportsDeveloperRole: false,
      supportsStore: false,
      supportsReasoningEffort: false,
    };
    const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

    const dashscopeModels: Model<any>[] = [
      {
        id: "qwen-plus",
        name: "Qwen Plus (Bailian)",
        api: "openai-completions",
        provider: "dashscope",
        baseUrl,
        compat,
        reasoning: false,
        input: ["text"],
        cost: zeroCost,
        contextWindow: 131072,
        maxTokens: 16384,
      },
      {
        id: "qwen3-coder-plus",
        name: "Qwen3 Coder Plus (Bailian)",
        api: "openai-completions",
        provider: "dashscope",
        baseUrl,
        compat,
        reasoning: false,
        input: ["text"],
        cost: zeroCost,
        contextWindow: 262144,
        maxTokens: 16384,
      },
      {
        id: "qwen-max",
        name: "Qwen Max (Bailian)",
        api: "openai-completions",
        provider: "dashscope",
        baseUrl,
        compat,
        reasoning: false,
        input: ["text"],
        cost: zeroCost,
        contextWindow: 131072,
        maxTokens: 16384,
      },
      {
        id: "qwen-turbo",
        name: "Qwen Turbo (Bailian)",
        api: "openai-completions",
        provider: "dashscope",
        baseUrl,
        compat,
        reasoning: false,
        input: ["text"],
        cost: zeroCost,
        contextWindow: 131072,
        maxTokens: 8192,
      },
    ];

    this.models.setProvider({
      id: "dashscope",
      name: "Alibaba Bailian (DashScope)",
      baseUrl,
      auth: {
        apiKey: {
          name: "Alibaba Bailian API Key (DASHSCOPE_API_KEY)",
          login: async () => {
            throw new Error("Set DASHSCOPE_API_KEY in your environment.");
          },
          resolve: async ({ ctx, credential, signal }) => {
            signal.throwIfAborted();
            if (credential?.key) {
              return { auth: { apiKey: credential.key }, env: credential.env, source: "stored credential" };
            }
            const value = await ctx.env("DASHSCOPE_API_KEY");
            signal.throwIfAborted();
            if (value) {
              return { auth: { apiKey: value }, source: "DASHSCOPE_API_KEY" };
            }
            return undefined;
          },
        },
      },
      getModels: () => dashscopeModels,
      stream: base.stream,
      streamSimple: base.streamSimple,
    });
  }

  /**
   * Cap per-request max_tokens regardless of the model catalog value.
   * Useful with prepaid credit limits (e.g. OpenRouter 402 preflight).
   */
  setMaxOutputTokens(cap: number | undefined): void {
    this.outputCap = cap;
  }

  /** Register a scripted offline provider and return its model. */
  enableMock(): Model<string> {
    if (!this.mock) {
      this.mock = fauxProvider({
        provider: "mock",
        models: [{ id: "kitecode-mock", name: "KiteCode Mock" }],
      });
      this.models.setProvider(this.mock.provider);
    }
    // Default reply so one-shot CLI runs (`-p`) produce useful output without
    // scripting; tests override this via setResponses.
    this.mock.setResponses([
      fauxAssistantMessage(
        "[KiteCode mock model] No real provider is configured. Set DASHSCOPE_API_KEY / ANTHROPIC_API_KEY / OPENAI_API_KEY " +
          "or choose a model in .tinycode/config.json to talk to a real LLM.",
      ),
    ]);
    return this.mock.getModel();
  }

  get mockHandle(): FauxProviderHandle | undefined {
    return this.mock;
  }

  /**
   * Resolve a concrete model from an optional provider/model pair.
   * Priority: explicit ref > first auth-configured model.
   * Throws ModelNotConfiguredError with actionable guidance when nothing is usable.
   */
  async resolve(ref?: ModelRef): Promise<Model<any>> {
    const wantsMock = ref?.provider === "mock";
    if (this.mock && (wantsMock || (!ref?.provider && !ref?.model))) {
      return this.mock.getModel();
    }

    if (ref?.provider && ref?.model) {
      const found = this.models.getModel(ref.provider, ref.model);
      if (!found) {
        throw new ModelNotConfiguredError(
          `Unknown model "${ref.provider}/${ref.model}". ` +
            `Run \`tinycode --list-models\` or check .tinycode/config.json.`,
        );
      }
      return found;
    }

    if (ref?.model) {
      for (const candidate of this.models.getModels()) {
        if (candidate.id === ref.model) return candidate;
      }
      throw new ModelNotConfiguredError(`Unknown model id "${ref.model}" in any registered provider.`);
    }

    // No preference: pick the first available model from a configured provider.
    const available = ref?.provider
      ? await this.models.getAvailable(ref.provider)
      : await this.models.getAvailable();
    const first = available[0];
    if (first) return first;

    throw new ModelNotConfiguredError(
      "No API key found for any supported provider.\n" +
        "Set one of DASHSCOPE_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, DEEPSEEK_API_KEY, ... in your environment,\n" +
        `or set {"provider": "...", "model": "..."} in .tinycode/config.json,\n` +
        `or run with a scripted offline model via KITECODE_MODEL=mock (or TINYCODE_MODEL=mock).`,
    );
  }

  /** Stream function handed to the pi Agent runtime. */
  readonly streamFn: StreamFn = (model, context, options) => {
    const requested = options?.maxTokens ?? (model as { maxTokens?: number }).maxTokens;
    const maxTokens =
      this.outputCap !== undefined && requested !== undefined
        ? Math.min(requested, this.outputCap)
        : requested;
    return this.models.streamSimple(model, context, { ...options, ...(maxTokens !== undefined ? { maxTokens } : {}) });
  };

  listCatalog(provider?: string): Model<any>[] {
    return [...this.models.getModels(provider)];
  }

  async availableWithAuth(): Promise<Model<any>[]> {
    return [...(await this.models.getAvailable())];
  }
}
