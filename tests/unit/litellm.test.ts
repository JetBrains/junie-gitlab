import assert from "node:assert/strict";
import {test} from "node:test";
import {junieProvider} from "../../src/litellm.js";

const proxy = {
    liteLLMUrl: "https://proxy.example.org", liteLLMApiKey: null, junieModel: "custom",
    junieApiKey: null, openaiApiKey: null, anthropicApiKey: null, grokApiKey: null,
    openrouterApiKey: null, googleApiKey: null,
};

test("proxy uses native environment variables and the existing model argument", () => {
    const inherited = {PATH: "/bin", GITLAB_TOKEN_FOR_JUNIE: "test-token", JUNIE_API_KEY: "direct", OPENAI_API_KEY: "other"};
    const result = junieProvider({...proxy, liteLLMApiKey: "private",
        junieApiKey: "direct", openaiApiKey: "other"}, inherited);
    assert.deepEqual(result.args, ["--model=custom"]);
    assert.deepEqual(result.env, {PATH: "/bin", JUNIE_LITELLM_URL: proxy.liteLLMUrl,
        JUNIE_LITELLM_API_KEY: "private"});
    assert.equal(inherited.JUNIE_API_KEY, "direct");
});

test("direct routes ignore a stray proxy key", () => {
    const direct = {...proxy, liteLLMUrl: null, liteLLMApiKey: "unused", junieModel: null};
    const result = junieProvider({...direct, openaiApiKey: "direct"}, {JUNIE_LITELLM_API_KEY: "unused"});
    assert.deepEqual(result.args, ["--openai-api-key=direct"]);
    assert.deepEqual(result.env, {});
    assert.deepEqual(junieProvider({...direct, junieApiKey: "token"}, {}).args, ["--auth", "token"]);
});

test("keyless proxy works locally but a key alone cannot select a proxy", async t => {
    const original = process.env;
    t.after(() => { process.env = original; });
    process.env = {
        CI_API_V4_URL: "https://example.org/api/v4", GITLAB_TOKEN_FOR_JUNIE: "test-token",
        PROJECT_ID: "1", CI_PROJECT_ID: "1", EVENT_KIND: "note", COMMENT_TEXT: "test",
        OBJECT_ID: "2", ISSUE_ID: "3", ISSUE_URL: "https://example.org/issues/3",
        JUNIE_LITELLM_URL: proxy.liteLLMUrl, JUNIE_MODEL: "custom",
    };
    const {api} = await import("../../src/api/gitlab-api.js");
    t.mock.method(api.Projects, "show", async () => ({
        name: "project", path_with_namespace: "group/project", default_branch: "main",
    }));
    const {extractGitLabContext} = await import("../../src/context.js");
    const {webhookEnv} = await import("../../src/webhook-env.js");
    const context = await extractGitLabContext({mrMode: "new"});
    assert.deepEqual(junieProvider(context, {}).env, {JUNIE_LITELLM_URL: proxy.liteLLMUrl});

    Object.assign(webhookEnv.liteLLMApiKey, {value: "private"});
    Object.assign(webhookEnv.liteLLMUrl, {value: " "});
    await assert.rejects(extractGitLabContext({mrMode: "new"}), /JUNIE_LITELLM_URL/);
});
