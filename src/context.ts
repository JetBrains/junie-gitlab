import {webhookEnv} from "./webhook-env.js";
import {getProjectById} from "./api/gitlab-api.js";

/**
 * MR event actions
 */
export type MREventAction = 'open' | 'update' | 'reopen' | 'close' | 'merge';

/**
 * Configuration options passed from CLI
 */
export interface CLIOptions {
    mrMode: 'append' | 'new';
}

/**
 * Base context shared by all event types
 */
interface BaseGitLabContext {
    // Project info
    projectId: number;
    projectName: string;
    projectPathWithNamespace: string;
    pipelineId: number;

    // API configuration
    apiV4Url: string;
    defaultBranch: string;
    gitlabToken: string;
    junieApiKey: string | null;

    // BYOK keys (alternatives to junieApiKey)
    openaiApiKey: string | null;
    anthropicApiKey: string | null;
    grokApiKey: string | null;
    openrouterApiKey: string | null;
    googleApiKey: string | null;

    // Junie configuration
    liteLLMUrl: string | null;
    liteLLMApiKey: string | null;
    junieModel: string | null;
    junieGuidelinesFilename: string | null;
    useMcp: boolean;
    usePipelineRedirect: boolean;
    customPrompt: string | null;

    // CLI options
    cliOptions: CLIOptions;

    // Job execution runtime info
    junieProjectId: number;
}

/**
 * Issue comment event context (note on issue)
 */
export interface IssueCommentEventContext extends BaseGitLabContext {
    eventKind: 'note';
    isMR: false;
    issueId: number;
    issueUrl: string;
    commentText: string;
    commentId: number;
}

/**
 * Merge request comment event context (note on MR)
 */
export interface MergeRequestCommentEventContext extends BaseGitLabContext {
    eventKind: 'note';
    isMR: true;
    mergeRequestId: number;
    mergeRequestSourceBranch: string;
    mergeRequestTargetBranch: string;
    mergeRequestDiscussionId: string;
    commentText: string;
    commentId: number;
}

/**
 * Merge request event context (MR opened, updated, etc.)
 */
export interface MergeRequestEventContext extends BaseGitLabContext {
    eventKind: 'merge_request';
    isMR: true;
    mrEventId: number;
    mrEventSourceBranch: string;
    mrEventTargetBranch: string;
    mrEventTitle: string;
    mrEventDescription: string;
    mrEventAction: MREventAction;
    mrEventUrl: string;
}

/**
 * Union type representing all possible GitLab execution contexts
 */
export type GitLabExecutionContext =
    | IssueCommentEventContext
    | MergeRequestCommentEventContext
    | MergeRequestEventContext;

/**
 * Extracts GitLab execution context from environment variables and CLI options
 */
export async function extractGitLabContext(cliOptions: CLIOptions): Promise<GitLabExecutionContext> {
    const projectId = webhookEnv.projectId.value!;
    const eventKind = webhookEnv.eventKind.value;

    const projectMeta = await getProjectById(projectId);

    if (!projectId) {
        throw new Error("CI_PROJECT_ID is required");
    }

    if (!eventKind) {
        throw new Error("EVENT_KIND is required");
    }

    const junieApiKey = webhookEnv.junieApiKey.value ?? null;
    const openaiApiKey = webhookEnv.openaiApiKey.value ?? null;
    const anthropicApiKey = webhookEnv.anthropicApiKey.value ?? null;
    const grokApiKey = webhookEnv.grokApiKey.value ?? null;
    const openrouterApiKey = webhookEnv.openrouterApiKey.value ?? null;
    const googleApiKey = webhookEnv.googleApiKey.value ?? null;

    const hasByokKey = openaiApiKey || anthropicApiKey || grokApiKey || openrouterApiKey || googleApiKey;
    const liteLLMUrl = webhookEnv.liteLLMUrl.value?.trim() || null;
    if (!junieApiKey && !hasByokKey && !liteLLMUrl) {
        throw new Error(
            "Missing required secret: provide JUNIE_LITELLM_URL, JUNIE_API_KEY or a BYOK key " +
            "(OPENAI_API_KEY, ANTHROPIC_API_KEY, GROK_API_KEY, OPENROUTER_API_KEY, or GOOGLE_API_KEY)"
        );
    }

    // Base context shared by all event types
    const baseContext: BaseGitLabContext = {
        // Project info
        projectId,
        projectName: projectMeta.name,
        projectPathWithNamespace: projectMeta.path_with_namespace,
        pipelineId: webhookEnv.pipelineId.value ?? 0,

        // API configuration
        apiV4Url: webhookEnv.apiV4Url.value!,
        defaultBranch: projectMeta.default_branch,
        gitlabToken: webhookEnv.gitlabToken.value!,
        junieApiKey,
        openaiApiKey,
        anthropicApiKey,
        grokApiKey,
        openrouterApiKey,
        googleApiKey,

        // Junie configuration
        liteLLMUrl,
        liteLLMApiKey: liteLLMUrl ? webhookEnv.liteLLMApiKey.value : null,
        junieModel: webhookEnv.junieModel.value,
        junieGuidelinesFilename: webhookEnv.junieGuidelinesFilename.value,
        useMcp: webhookEnv.useMcp.value,
        usePipelineRedirect: webhookEnv.usePipelineRedirect.value,
        customPrompt: webhookEnv.junieCustomPrompt.value,

        // CLI options
        cliOptions,

        // Job execution runtime info
        junieProjectId: webhookEnv.junieProjectId.value!,
    };

    let context: GitLabExecutionContext;

    switch (eventKind) {
        case 'note': {
            const commentText = webhookEnv.commentText.value;
            const commentId = webhookEnv.objectId.value;

            if (!commentText || !commentId) {
                throw new Error("Comment text and ID are required for note events");
            }

            // Check if this is a comment on an issue or MR
            const issueId = webhookEnv.issueId.value;
            const mergeRequestId = webhookEnv.mergeRequestId.value;

            if (issueId && webhookEnv.issueUrl.value) {
                // Issue comment event
                context = {
                    ...baseContext,
                    eventKind: 'note',
                    isMR: false,
                    issueId,
                    issueUrl: webhookEnv.issueUrl.value,
                    commentText,
                    commentId,
                };
            } else if (
                mergeRequestId &&
                webhookEnv.mergeRequestSourceBranch.value &&
                webhookEnv.mergeRequestTargetBranch.value &&
                webhookEnv.mergeRequestDiscussionId.value
            ) {
                // MR comment event
                context = {
                    ...baseContext,
                    eventKind: 'note',
                    isMR: true,
                    mergeRequestId,
                    mergeRequestSourceBranch: webhookEnv.mergeRequestSourceBranch.value,
                    mergeRequestTargetBranch: webhookEnv.mergeRequestTargetBranch.value,
                    mergeRequestDiscussionId: webhookEnv.mergeRequestDiscussionId.value,
                    commentText,
                    commentId,
                };
            } else {
                throw new Error("Invalid note event: missing issue or MR context");
            }
            break;
        }

        case 'merge_request': {
            const mrEventId = webhookEnv.mergeRequestEventId.value;
            const mrEventSourceBranch = webhookEnv.mergeRequestEventSourceBranch.value;
            const mrEventTargetBranch = webhookEnv.mergeRequestEventTargetBranch.value;
            const mrEventTitle = webhookEnv.mergeRequestEventTitle.value;
            const mrEventDescription = webhookEnv.mergeRequestEventDescription.value;
            const mrEventAction = webhookEnv.mergeRequestEventAction.value;
            const mrEventUrl = webhookEnv.mergeRequestEventUrl.value;

            if (
                !mrEventId ||
                !mrEventSourceBranch ||
                !mrEventTargetBranch ||
                !mrEventTitle ||
                mrEventDescription === null ||
                !mrEventAction ||
                !mrEventUrl
            ) {
                throw new Error("Missing required fields for merge_request event");
            }

            context = {
                ...baseContext,
                eventKind: 'merge_request',
                isMR: true,
                mrEventId,
                mrEventSourceBranch,
                mrEventTargetBranch,
                mrEventTitle,
                mrEventDescription,
                mrEventAction: mrEventAction as MREventAction,
                mrEventUrl,
            };
            break;
        }

        default:
            throw new Error(`Unsupported event kind: ${eventKind}`);
    }

    return context;
}

// ============================================================================
// Type Guard Functions
// ============================================================================

/**
 * Checks if the context is an issue comment event
 */
export function isIssueCommentEvent(
    context: GitLabExecutionContext
): context is IssueCommentEventContext {
    return context.eventKind === 'note' && !context.isMR;
}

/**
 * Checks if the context is a merge request comment event
 */
export function isMergeRequestCommentEvent(
    context: GitLabExecutionContext
): context is MergeRequestCommentEventContext {
    return context.eventKind === 'note' && context.isMR;
}

/**
 * Checks if the context is a merge request event (open, update, etc.)
 */
export function isMergeRequestEvent(
    context: GitLabExecutionContext
): context is MergeRequestEventContext {
    return context.eventKind === 'merge_request';
}

/**
 * Checks if the context is a note event (issue or MR comment)
 */
export function isNoteEvent(
    context: GitLabExecutionContext
): context is IssueCommentEventContext | MergeRequestCommentEventContext {
    return context.eventKind === 'note';
}

export function isMRCommandEvent(command: RegExp, context: MergeRequestCommentEventContext, customPrompt?: string) {
    const isCommandInPrompt = customPrompt && command.test(customPrompt);
    const isCommandInComment = command.test(context.commentText);
    const result = isCommandInPrompt || isCommandInComment;
    console.log(`Is MR command ${command} event: ${result}`);
    return result;

}
