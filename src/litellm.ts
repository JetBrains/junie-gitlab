import type {GitLabExecutionContext} from "./context.js";

type ProviderConfig = Pick<GitLabExecutionContext,
    "junieModel" | "liteLLMUrl" | "liteLLMApiKey" | "junieApiKey" | "openaiApiKey" |
    "anthropicApiKey" | "grokApiKey" | "openrouterApiKey" | "googleApiKey">;

export function junieProvider(config: ProviderConfig, inherited: NodeJS.ProcessEnv) {
    const env = {...inherited};
    const args: string[] = [];
    const url = config.liteLLMUrl?.trim();
    delete env.JUNIE_LITELLM_URL;
    delete env.JUNIE_LITELLM_API_KEY;
    if (url) {
        // Use the CLI's native proxy settings. Keep other provider credentials out of proxy mode.
        for (const name of ["GITLAB_TOKEN_FOR_JUNIE", "INPUT_TOKEN", "CI_JOB_TOKEN", "JUNIE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY",
            "GROK_API_KEY", "OPENROUTER_API_KEY", "GOOGLE_API_KEY"]) {
            delete env[name];
        }
        env.JUNIE_LITELLM_URL = url;
        if (config.liteLLMApiKey) env.JUNIE_LITELLM_API_KEY = config.liteLLMApiKey;
    } else {
        if (config.junieApiKey) args.push("--auth", config.junieApiKey);
        if (config.openaiApiKey) args.push(`--openai-api-key=${config.openaiApiKey}`);
        if (config.anthropicApiKey) args.push(`--anthropic-api-key=${config.anthropicApiKey}`);
        if (config.grokApiKey) args.push(`--grok-api-key=${config.grokApiKey}`);
        if (config.openrouterApiKey) args.push(`--openrouter-api-key=${config.openrouterApiKey}`);
        if (config.googleApiKey) args.push(`--google-api-key=${config.googleApiKey}`);
    }
    if (config.junieModel) args.push(`--model=${config.junieModel}`);
    return {args, env};
}
