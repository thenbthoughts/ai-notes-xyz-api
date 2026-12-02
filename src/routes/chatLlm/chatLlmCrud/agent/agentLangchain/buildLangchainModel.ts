import { ChatOpenAI } from '@langchain/openai';

import { LlmConfig } from '../../chatUtils/chatLlmGetLlmConfig';

const stripTrailingSlash = (url: string): string => {
    return url.trim().replace(/\/+$/, '');
};

/** OpenAI-compatible root: drop a trailing /chat/completions if the stored endpoint has one. */
const stripChatCompletions = (url: string): string => {
    const trimmed = stripTrailingSlash(url);
    const suffix = '/chat/completions';
    if (trimmed.endsWith(suffix)) {
        return stripTrailingSlash(trimmed.slice(0, trimmed.length - suffix.length));
    }
    return trimmed;
};

const ensureV1 = (endpoint: string): string => {
    const base = stripChatCompletions(endpoint);
    if (base.endsWith('/v1')) {
        return base;
    }
    return `${base}/v1`;
};

/**
 * API root for ChatOpenAI (no /chat/completions).
 * Groq and OpenRouter are fixed. LocalAI and Ollama use {endpoint}/v1.
 * OpenAI-compatible uses the configured endpoint with /chat/completions removed.
 */
export const openAiBaseUrlForLlmConfig = (config: LlmConfig): string => {
    if (config.provider === 'groq') {
        return 'https://api.groq.com/openai/v1';
    }
    if (config.provider === 'openrouter') {
        return 'https://openrouter.ai/api/v1';
    }
    if (config.provider === 'localai' || config.provider === 'ollama') {
        return ensureV1(config.apiEndpoint || '');
    }
    return stripChatCompletions(config.apiEndpoint || '');
};

export const buildLangchainModel = (config: LlmConfig): ChatOpenAI => {
    const apiKey = config.apiKey.trim() ? config.apiKey : 'local';
    return new ChatOpenAI({
        model: config.model,
        apiKey,
        temperature: 0,
        useResponsesApi: false,
        configuration: {
            baseURL: openAiBaseUrlForLlmConfig(config),
            defaultHeaders: config.customHeaders,
        },
    });
};
