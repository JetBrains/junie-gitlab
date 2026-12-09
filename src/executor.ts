import {runCommand} from "./utils/commands.js";
import {
    createMergeRequest,
    api, getProjectCiConfigPath, getProjectById, updateProjectCiConfigPath, runPipeline, getAllProjectAccessTokens
} from "./api/gitlab-api.js";
import {execFileSync, execSync} from "child_process";
import * as fs from "fs";
import {GitLabDataFetcher} from "./api/gitlab-data-fetcher.js";
import {
    addAllToGit,
    checkForChanges,
    checkoutBranch,
    fetchBranch,
    checkoutLocalBranch,
    commitGitChanges, initGit,
    pushGitChanges
} from "./api/git-api.js";
import {
    FailedTaskExtractionResult,
    IssueCommentTask, JunieTask,
    MergeRequestCommentTask,
    MergeRequestEventTask,
    TaskExtractionResult
} from "./models/task-extraction-result.js";
import {submitFeedback} from "./feedback.js";
import {logger} from "./utils/logging.js";
import {initJunieMcpConfig} from "./mcp.js";
import {
    GitLabExecutionContext,
    isIssueCommentEvent,
    isMergeRequestCommentEvent,
    isMergeRequestEvent
} from "./context.js";
import {writeToFile} from "./utils/io.js";
import {neutralizeJunieTriggers} from "./utils/sanitizer.js";
import {Variable, webhookEnv} from "./webhook-env.js";
import {PipelineVariableSchema} from "@gitbeaker/rest";
import {PROJECT_ACCESS_TOKEN_NAME} from "./constants/gitlab.js";

const cacheDir = "/junieCache";
const literalMentions = ['@junie', '#junie'];
const CODE_REVIEW_MCP_SYSTEM_PROMPT =
    "You are running inside a GitLab CI integration with the GitLab MCP server enabled. " +
    "To publish inline code review comments on the Merge Request, you MUST use the GitLab MCP tool `mcp_gitlab_create_merge_request_thread` (`create_merge_request_thread`) " +
    "(with the project ID and `merge_request_iid` provided in the task context). " +
    "If `mcp_gitlab_create_merge_request_thread` is not currently available, first call `enable_mcp` for the `gitlab` MCP server to enable all its tools, and then publish the inline comments. " +
    "Never call the built-in `post_inline_review_comment` tool because it is local-only and does not publish comments to GitLab.";

export async function execute(context: GitLabExecutionContext) {
    const taskExtractionResult = await extractTaskFromEnv(context);

    if (taskExtractionResult.success) {

        /**
         * Handle pipeline redirection logic.
         * If usePipelineRedirect is set to true – it will trigger a pipeline in a user-project instead of continuing
         * its execution in the current project.
         */
        if (context.usePipelineRedirect && context.projectId !== context.junieProjectId) {
            logger.info(`Redirecting pipeline to Junie project ${context.junieProjectId}`);
            const originalCiSource = await getProjectCiConfigPath(context.projectId);
            logger.info(`Original CI config path: ${originalCiSource ? `"${originalCiSource}"` : "[none]"}`);
            const currentProject = await getProjectById(context.junieProjectId);
            const targetProject = await getProjectById(context.projectId);
            const filePath = `child-pipeline.yml@${currentProject.path_with_namespace}`;
            await updateProjectCiConfigPath(context.projectId, filePath);
            try {
                const variables: PipelineVariableSchema[] = [];
                Object.keys(webhookEnv).forEach(key => {
                    const value = (webhookEnv as any)[key];
                    if (value instanceof Variable && value.mappedValue !== null) {
                        variables.push({key: value.key, value: value.value});
                    }
                });
                if (webhookEnv.junieApiKey.value) {
                    variables.push({key: webhookEnv.junieApiKey.key, value: webhookEnv.junieApiKey.value});
                }
                for (const byokVar of [
                    webhookEnv.openaiApiKey,
                    webhookEnv.anthropicApiKey,
                    webhookEnv.grokApiKey,
                    webhookEnv.openrouterApiKey,
                    webhookEnv.googleApiKey,
                ]) {
                    if (byokVar.value) {
                        variables.push({key: byokVar.key, value: byokVar.value});
                    }
                }
                variables.push({
                    key: webhookEnv.gitlabToken.key,
                    value: webhookEnv.gitlabToken.value!,
                });
                await runPipeline(
                    targetProject.id,
                    targetProject.default_branch, // ?
                    variables,
                );
            } catch (e) {
                logger.error("Failed to redirect pipeline", e);
            } finally {
                await updateProjectCiConfigPath(context.projectId, originalCiSource);
            }
            return;
        }

        const projectPath = context.projectPathWithNamespace;

        // Configure glab authentication
        try {
            const parsedUrl = new URL(context.apiV4Url);
            const glabHost = parsedUrl.host;
            const glabProtocol = parsedUrl.protocol.replace(':', ''); // 'http' or 'https'
            logger.info(`Configuring glab authentication for ${glabProtocol}://${glabHost}`);
            execSync(`echo "${context.gitlabToken}" | glab auth login --hostname ${glabHost} --stdin`, {stdio: 'inherit'});
            execSync(`glab config set --host ${glabHost} api_protocol ${glabProtocol}`, {stdio: 'pipe'});
            const authCheckOutput = execSync(`glab api user --hostname ${glabHost}`, { stdio: 'pipe' }).toString();
            const { username, name } = JSON.parse(authCheckOutput);
            logger.info(`glab authentication configured successfully. Current user: ${username} (${name})`);
        } catch (error) {
            logger.error("Failed to configure glab authentication:", error);
        }

        logger.info(`Using MCP: ${context.useMcp ? 'yes' : 'no'}`);
        if (context.useMcp) {
            initJunieMcpConfig(context.apiV4Url, context.gitlabToken, context.projectId);
        }

        const executionStartFeedback = taskExtractionResult.generateExecutionStartedFeedback();
        for (const feedback of executionStartFeedback) {
            await submitFeedback(feedback);
        }

        // checkout another branch if needed:
        const branchToPull = taskExtractionResult.checkoutBranch;
        const targetBranch = taskExtractionResult.targetBranch;
        if (targetBranch && targetBranch !== branchToPull) {
            await fetchBranch(projectPath, targetBranch);
        }
        await checkoutBranch(projectPath, branchToPull);

        const junieTask = await taskExtractionResult.generateJuniePrompt(context.useMcp);

        // Decide the working branch BEFORE running Junie. We must not let the
        // agent run on the target branch (e.g. `main`): if Junie performs its
        // own `git commit && git push` via shell tools, those changes would
        // land directly in the target branch (the remote is already
        // authenticated with a push-capable token in `setRemoteIfNeeded`).
        // Mirrors `WORKING_BRANCH` preparation in junie-github-action's
        // `prepare` step. Cases:
        //   - codeReview task: no commits expected, stay where we are;
        //   - MR comment/event with mrMode === "append" on a non-default
        //     branch: append commits to the MR's source branch (current);
        //   - everything else: create an isolated `junie/<ts>` branch now,
        //     so any agent-side push goes there, not to the target.
        const isAppendMode = (taskExtractionResult instanceof MergeRequestCommentTask
                || taskExtractionResult instanceof MergeRequestEventTask)
            && context.cliOptions.mrMode === "append"
            && branchToPull !== context.defaultBranch;
        let workingBranch = branchToPull;
        if (!junieTask.codeReviewTask && !isAppendMode) {
            workingBranch = `junie/${Date.now()}`;
            logger.info(`Pre-creating working branch ${workingBranch} (off ${branchToPull}) before running Junie`);
            await checkoutLocalBranch(workingBranch);
        }

        const resultJson = runJunie(
            junieTask,
            context.junieApiKey,
            {
                openaiApiKey: context.openaiApiKey,
                anthropicApiKey: context.anthropicApiKey,
                grokApiKey: context.grokApiKey,
                openrouterApiKey: context.openrouterApiKey,
                googleApiKey: context.googleApiKey,
            },
            context.junieModel,
            context.junieGuidelinesFilename,
            context.useMcp,
        );
        logger.debug("Full output: " + resultJson.trim());
        const result = JSON.parse(resultJson);

        const outcome: string | null = result["result"] ?? null;
        const taskName: string | null = result["taskName"] ?? null;

        logger.info("Execution result: " + outcome);

        const commitMessage = `generated changes by Junie: ${taskName ?? 'task completed'}`;

        let createdMrUrl: string | null = null;

        if (junieTask.codeReviewTask) {
            await initGit()
        } else if (isAppendMode) {
            await pushChangesToTheSameBranch(
                projectPath,
                workingBranch,
                commitMessage,
            );
        } else {
            createdMrUrl = await pushChangesAsMergeRequest(
                context.projectId,
                projectPath,
                taskExtractionResult.getTitle(),
                taskExtractionResult.generateMrIntro(outcome),
                commitMessage,
                workingBranch,
                branchToPull,
            );
        }

        const executionFinishedFeedback = taskExtractionResult.generateExecutionFinishedFeedback(outcome, taskName, createdMrUrl);
        for (const feedback of executionFinishedFeedback) {
            await submitFeedback(feedback);
        }

        // TODO: ?
    } else {
        logger.info(`No task detected: ${taskExtractionResult.reason}`);
        /**
         * During the "cleanup" stage of a GitLab pipeline, the wrapper will delete a current running pipeline in case
         * there is an environment variable DELETE_PIPELINE set to 'true':
         */
        writeToFile(`${cacheDir}/wrapper-outputs.env`, "DELETE_PIPELINE=true");
    }
}

async function extractTaskFromEnv(context: GitLabExecutionContext): Promise<TaskExtractionResult> {
    const {projectId, customPrompt} = context;
    const dataFetcher = new GitLabDataFetcher(api);

    // Issue comment event
    if (isIssueCommentEvent(context)) {
        const hasMention = await checkTextForJunieMention(projectId, context.commentText);
        if (!hasMention) {
            return new FailedTaskExtractionResult("Comment doesn't contain mention to Junie");
        }

        // Fetch rich issue data with discussions
        logger.debug('Fetching rich issue data...');
        const fetchedData = await dataFetcher.fetchIssueData(projectId, context.issueId);

        return new IssueCommentTask(
            context,
            fetchedData,
            context.defaultBranch,
        );
    }

    // MR comment event
    if (isMergeRequestCommentEvent(context)) {
        const hasMention = await checkTextForJunieMention(projectId, context.commentText);
        if (!hasMention) {
            return new FailedTaskExtractionResult("Comment doesn't contain mention to Junie");
        }

        // Fetch rich MR data with commits, discussions, and changes
        logger.debug('Fetching rich MR data...');
        const fetchedData = await dataFetcher.fetchMergeRequestData(projectId, context.mergeRequestId);

        return new MergeRequestCommentTask(
            context,
            fetchedData
        );
    }

    // MR event (open, update, reopen)
    if (isMergeRequestEvent(context)) {
        // Only trigger actions if custom prompt is set
        if (customPrompt) {
            // Fetch rich MR data with commits, discussions, and changes
            logger.debug('Fetching rich MR data for event...');
            const fetchedData = await dataFetcher.fetchMergeRequestData(projectId, context.mrEventId);

            return new MergeRequestEventTask(context, fetchedData);
        } else {
            return new FailedTaskExtractionResult(`MR event action '${context.mrEventAction}' no custom prompt set`);
        }
    }
    // This should never happen due to exhaustive type checking in extractGitLabContext
    return new FailedTaskExtractionResult(`Unsupported event: ${JSON.stringify(context)}`);
}

function runJunie(
    junieTask: JunieTask,
    apiKey: string | null,
    byokKeys: {
        openaiApiKey: string | null;
        anthropicApiKey: string | null;
        grokApiKey: string | null;
        openrouterApiKey: string | null;
        googleApiKey: string | null;
    },
    model: string | null,
    guidelinesFilename: string | null,
    useMcp: boolean,
): string {
    runCommand(`mkdir -p ${cacheDir}`);
    logger.debug(`Running Junie with task (length: ${junieTask.task?.length ?? 0})`);

    const junieOutputFile = `${cacheDir}/junie_output.json`;
    const junieInputJson = JSON.stringify(junieTask, null, 2);

    try {
        if (fs.existsSync(junieOutputFile)) {
            fs.unlinkSync(junieOutputFile);
        }

        const args: string[] = [
            `--cache-dir=${cacheDir}`,
            "--output-format=json",
            "--input-format=json",
            `--json-output-file=${junieOutputFile}`,
            "--skip-update-check",
        ];

        if (apiKey) args.push("--auth", apiKey);
        if (model) args.push(`--model=${model}`);
        if (guidelinesFilename) args.push(`--guidelines-file=${guidelinesFilename}`);
        if (byokKeys.openaiApiKey) args.push(`--openai-api-key=${byokKeys.openaiApiKey}`);
        if (byokKeys.anthropicApiKey) args.push(`--anthropic-api-key=${byokKeys.anthropicApiKey}`);
        if (byokKeys.grokApiKey) args.push(`--grok-api-key=${byokKeys.grokApiKey}`);
        if (byokKeys.openrouterApiKey) args.push(`--openrouter-api-key=${byokKeys.openrouterApiKey}`);
        if (byokKeys.googleApiKey) args.push(`--google-api-key=${byokKeys.googleApiKey}`);

        if (junieTask.codeReviewTask && useMcp) {
            args.push(`--system-prompt=${CODE_REVIEW_MCP_SYSTEM_PROMPT}`);
        }

        // Pass task via stdin to avoid ARG_MAX limit and invoke without shell interpolation;
        // inherit stdout/stderr so CI logs capture output on failure and avoid the 1MB maxBuffer limit
        execFileSync("junie", args, {
            input: junieInputJson,
            encoding: "utf-8",
            stdio: ["pipe", "inherit", "inherit"],
        });

        // Read output from file
        const output = fs.readFileSync(junieOutputFile, 'utf-8');
        logger.debug(`Junie output read from: ${junieOutputFile}`);
        return output;
    } catch (e) {
        logger.error("Failed to run Junie", e);
        throw e;
    }
}

async function stageAndLogChanges() {
    await addAllToGit();

    logger.info('Git status:');
    const status = await checkForChanges();
    status.files.forEach(file => logger.info(`- [${file.index}] ${file.path}`));
    return status.files.filter(file => file.index !== ' ' && file.index !== '?');
}

async function pushChangesAsMergeRequest(
    projectId: number,
    projectPath: string,
    mrTitle: string,
    mrDescription: string,
    commitMessage: string,
    branchName: string,
    mergeTargetBranch: string,
): Promise<string | null> {
    const stagedChanges = await stageAndLogChanges();
    if (stagedChanges.length === 0) {
        logger.warn('No changes to commit');
        return null;
    }

    logger.info(`Changes will be pushed to branch ${branchName} and a merge request will be created (target: ${mergeTargetBranch}).`)
    // initializeGitLFS();

    await commitGitChanges(commitMessage);
    await pushGitChanges(projectPath, branchName);

    const mr = await createMergeRequest(
        projectId,
        branchName,
        mergeTargetBranch,
        neutralizeJunieTriggers(mrTitle),
        neutralizeJunieTriggers(mrDescription),
    );
    return mr.web_url;
}

async function pushChangesToTheSameBranch(
    projectPath: string,
    branchName: string,
    commitMessage: string,
) {
    const stagedChanges = await stageAndLogChanges();
    if (stagedChanges.length === 0) {
        logger.warn('No changes to commit');
        return;
    }
    logger.info(`Changes will be pushed to the current branch ${branchName}.`);
    // initializeGitLFS();

    await commitGitChanges(commitMessage);
    await pushGitChanges(projectPath, branchName);
}

/**
 * Checks if the given text contains a mention to Junie bot. There are basically two cases when it does:
 * 1. If there is a literal mention (e.g. "@junie" or "#junie" in the text)
 * 2. If a bot created during the init phase is mentioned (so there is a tagged user with a name == PROJECT_ACCESS_TOKEN_NAME)
 * @param projectId
 * @param text
 */
async function checkTextForJunieMention(
    projectId: number,
    text: string,
): Promise<boolean> {
    if (literalMentions.some(mention => text.toLowerCase().includes(mention.toLowerCase()))) {
        logger.info('Detected literal junie mention');
        return true;
    }
    const tokens = await getAllProjectAccessTokens(projectId);
    return tokens.some(token => token.active && !token.revoked && token.name === PROJECT_ACCESS_TOKEN_NAME);
}
