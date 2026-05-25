import {setup} from '../../../../setup.mjs';

const appName = 'GraphProviderDispatchTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect} from '@playwright/test';
import Neo            from '../../../../../../src/Neo.mjs';
import * as core      from '../../../../../../src/core/_export.mjs';

test.describe('buildGraphProvider (#11965 Sub-2 cycle-3)', () => {
    let buildGraphProvider;

    test.beforeAll(async () => {
        const mod = await import('../../../../../../ai/services/graph/providerDispatch.mjs');
        buildGraphProvider = mod.buildGraphProvider;
    });

    test('throws for unsupported modelProvider (no silent fallback)', () => {
        expect(() => buildGraphProvider({
            modelProvider: 'bogus-provider'
        })).toThrow(/buildGraphProvider: unsupported modelProvider 'bogus-provider'.*Expected one of.*gemini.*ollama.*openAiCompatible/);

        expect(() => buildGraphProvider({
            modelProvider: 'mystery'
        })).toThrow(/buildGraphProvider: unsupported modelProvider 'mystery'/);
    });

    test('modelProvider=gemini throws explicitly when GEMINI_API_KEY is missing', () => {
        expect(() => buildGraphProvider({
            modelProvider: 'gemini',
            geminiApiKey : null,
            geminiClientFactory: () => { throw new Error('factory should not be called when key missing'); }
        })).toThrow(/modelProvider='gemini' requires GEMINI_API_KEY/);
    });

    test('modelProvider=gemini returns adapter exposing generate() with {content, raw} envelope', async () => {
        const factoryCalls = [];
        const fakeGeminiModel = {
            async generateContent(prompt) {
                return {
                    response: {text: () => `gemini-content-for: ${prompt}`}
                };
            }
        };

        const provider = buildGraphProvider({
            modelProvider     : 'gemini',
            geminiApiKey      : 'fake-key',
            geminiModelName   : 'gemini-2.5-flash',
            geminiClientFactory: (apiKey, modelName) => {
                factoryCalls.push({apiKey, modelName});
                return fakeGeminiModel;
            }
        });

        expect(typeof provider.generate).toBe('function');
        expect(factoryCalls).toEqual([{apiKey: 'fake-key', modelName: 'gemini-2.5-flash'}]);

        const result = await provider.generate('topology prompt');

        // Adapter normalizes Gemini's `{response: {text()}}` to `{content, raw}` shape
        // matching ollama/openAiCompatible — so graph services don't need provider-specific
        // branches at the callsite.
        expect(result.content).toBe('gemini-content-for: topology prompt');
        expect(result.raw).toBeDefined();
    });

    test('modelProvider=ollama instantiates native Ollama provider with config', () => {
        const factoryCalls = [];
        const fakeProvider = {generate: async () => ({content: 'ollama-result'})};

        const provider = buildGraphProvider({
            modelProvider        : 'ollama',
            ollamaConfig         : {host: 'http://ollama.test', model: 'gemma4', embeddingModel: 'qwen-embed'},
            ollamaProviderFactory: (cfg) => {
                factoryCalls.push(cfg);
                return fakeProvider;
            }
        });

        expect(provider).toBe(fakeProvider);
        expect(factoryCalls).toEqual([{
            modelName     : 'gemma4',
            host          : 'http://ollama.test',
            embeddingModel: 'qwen-embed'
        }]);
    });

    test('modelProvider=ollama defaults embeddingModel to null when not configured', () => {
        const factoryCalls = [];
        buildGraphProvider({
            modelProvider        : 'ollama',
            ollamaConfig         : {host: 'http://ollama.test', model: 'gemma4'}, // no embeddingModel
            ollamaProviderFactory: (cfg) => { factoryCalls.push(cfg); return {generate: async () => ({})}; }
        });

        expect(factoryCalls[0].embeddingModel).toBe(null);
    });

    test('modelProvider=openAiCompatible instantiates OpenAi-compatible provider with config', () => {
        const factoryCalls = [];
        const fakeProvider = {generate: async () => ({content: 'oai-result'})};

        const provider = buildGraphProvider({
            modelProvider                  : 'openAiCompatible',
            openAiCompatibleConfig         : {host: 'http://oai.test', model: 'gemma-4-31b', apiKey: 'sk-test'},
            openAiCompatibleProviderFactory: (cfg) => {
                factoryCalls.push(cfg);
                return fakeProvider;
            }
        });

        expect(provider).toBe(fakeProvider);
        expect(factoryCalls).toEqual([{
            modelName: 'gemma-4-31b',
            host     : 'http://oai.test',
            apiKey   : 'sk-test'
        }]);
    });

    test('modelProvider=openAiCompatible defaults apiKey to empty when not configured', () => {
        const factoryCalls = [];
        buildGraphProvider({
            modelProvider                  : 'openAiCompatible',
            openAiCompatibleConfig         : {host: 'http://oai.test', model: 'oai-model'}, // no apiKey
            openAiCompatibleProviderFactory: (cfg) => { factoryCalls.push(cfg); return {generate: async () => ({})}; }
        });

        expect(factoryCalls[0].apiKey).toBe('');
    });

    test('returned provider exposes generate() method (Ollama envelope shape)', async () => {
        const provider = buildGraphProvider({
            modelProvider        : 'ollama',
            ollamaConfig         : {host: 'http://ollama.test', model: 'gemma4'},
            ollamaProviderFactory: () => ({
                async generate(input) {
                    return {content: 'ollama-generated', raw: {message: {content: 'ollama-generated'}}};
                }
            })
        });

        const result = await provider.generate('hello world');
        expect(result.content).toBe('ollama-generated');
    });

    test('returned provider exposes generate() method (OpenAiCompatible envelope shape)', async () => {
        const provider = buildGraphProvider({
            modelProvider                  : 'openAiCompatible',
            openAiCompatibleConfig         : {host: 'http://oai.test', model: 'oai-model'},
            openAiCompatibleProviderFactory: () => ({
                async generate(input) {
                    return {content: 'oai-generated'};
                }
            })
        });

        const result = await provider.generate('hello world');
        expect(result.content).toBe('oai-generated');
    });
});
