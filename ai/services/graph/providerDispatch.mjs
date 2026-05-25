import {GoogleGenerativeAI} from '@google/generative-ai';
import Ollama               from '../../provider/Ollama.mjs';
import OpenAiCompatible     from '../../provider/OpenAiCompatible.mjs';

/**
 * @summary Resolves a chat-capable provider for graph-generation callsites
 * based on the active `modelProvider` selector.
 *
 * Graph-generation services (`SemanticGraphExtractor`, `GoldenPathSynthesizer`,
 * `TopologyInferenceEngine`) all need a `provider.generate(prompt)`-shaped
 * client. This helper is the single dispatch seam.
 *
 * **Provider contract** — every branch returns an object with `generate(promptText)`
 * that resolves to `{content: String, raw: Object}`. Gemini's native API returns
 * `{response: {text(): String}}`; the gemini branch adapts that shape to match
 * Ollama / OpenAI-compatible.
 *
 * Pure function with injectable factories; tests verify selector behavior
 * without touching real endpoints.
 *
 * @param {Object} options
 * @param {String} options.modelProvider One of `'gemini'`, `'ollama'`, `'openAiCompatible'`.
 *     Unknown values throw explicitly (no silent fallback to a different family).
 * @param {Object} [options.ollamaConfig] `{host, model, embeddingModel}` config block.
 * @param {Object} [options.openAiCompatibleConfig] `{host, model, apiKey, ...}` config block.
 * @param {String} [options.geminiApiKey] Defaults to `process.env.GEMINI_API_KEY`.
 *     Required when `modelProvider === 'gemini'`; throws if missing.
 * @param {String} [options.geminiModelName] Gemini model name (e.g. `'gemini-2.5-flash'`);
 *     defaults to `aiConfig.modelName` shape via caller pass-through.
 * @param {Function} [options.ollamaProviderFactory] Test seam — defaults to `Neo.create(Ollama, cfg)`.
 * @param {Function} [options.openAiCompatibleProviderFactory] Test seam — defaults to `Neo.create(OpenAiCompatible, cfg)`.
 * @param {Function} [options.geminiClientFactory] Test seam — defaults to
 *     `new GoogleGenerativeAI(apiKey).getGenerativeModel({model})`.
 * @returns {{generate: Function}} Provider with `generate(prompt)` → `{content, raw}` shape.
 * @throws {Error} For unsupported `modelProvider` values, or `gemini` without `GEMINI_API_KEY`.
 */
export function buildGraphProvider({
    modelProvider,
    ollamaConfig,
    openAiCompatibleConfig,
    geminiApiKey                    = process.env.GEMINI_API_KEY,
    geminiModelName                 = 'gemini-2.5-flash',
    ollamaProviderFactory           = (cfg) => Neo.create(Ollama, cfg),
    openAiCompatibleProviderFactory = (cfg) => Neo.create(OpenAiCompatible, cfg),
    geminiClientFactory             = (apiKey, modelName) => new GoogleGenerativeAI(apiKey).getGenerativeModel({model: modelName})
}) {
    switch (modelProvider) {
        case 'gemini': {
            if (!geminiApiKey) {
                throw new Error(
                    `buildGraphProvider: modelProvider='gemini' requires GEMINI_API_KEY ` +
                    `(env var or geminiApiKey option). Set the env var, or configure ` +
                    `modelProvider='openAiCompatible' / 'ollama' for graph dispatch.`
                );
            }
            const geminiModel = geminiClientFactory(geminiApiKey, geminiModelName);
            return {
                async generate(promptText) {
                    const result = await geminiModel.generateContent(promptText);
                    return {
                        content: result.response.text(),
                        raw    : result
                    };
                }
            };
        }

        case 'ollama':
            return ollamaProviderFactory({
                modelName     : ollamaConfig?.model,
                host          : ollamaConfig?.host,
                embeddingModel: ollamaConfig?.embeddingModel || null
            });

        case 'openAiCompatible':
            return openAiCompatibleProviderFactory({
                modelName: openAiCompatibleConfig?.model,
                host     : openAiCompatibleConfig?.host,
                apiKey   : openAiCompatibleConfig?.apiKey || ''
            });

        default:
            throw new Error(
                `buildGraphProvider: unsupported modelProvider '${modelProvider}'. ` +
                `Expected one of: 'gemini', 'ollama', 'openAiCompatible'.`
            );
    }
}
