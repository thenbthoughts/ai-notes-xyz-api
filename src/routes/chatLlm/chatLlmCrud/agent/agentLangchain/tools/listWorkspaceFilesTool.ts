import axios from 'axios';

import { ModelAgentMemory } from '../../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentMemory.schema';
import { ModelUserApiKey } from '../../../../../../schema/schemaUser/SchemaUserApiKey.schema';
import { getApiKeyByObject } from '../../../../../../utils/llm/llmCommonFunc';
import {
    AGENT_SHELL_CONTEXT_FILE_LIMIT,
    formatAgentShellListingForContext,
    normalizeAgentShellListing,
} from '../../agentUtils/agentShell/agentShellListing';
import { agentTaskFilesDir, getAgentShellConfig } from '../../agentUtils/agentShell/agentShellWorkspace';
import { listWorkspaceFilesSchema } from '../agentToolSchemas';
import { AgentToolDefinition } from '../agentToolTypes';
import { writeUpdate } from '../../agentWork/agentWriteUpdate';

export const listWorkspaceFilesTool: AgentToolDefinition = {
    name: 'list_workspace_files',
    description:
        'Search/list files in the Agent Workspace for this thread. The planner is not given a working directory or file dump — call this to locate uploads or created files.',
    schema: listWorkspaceFilesSchema,
    execute: async (ctx) => {
        const agentShellDir = agentTaskFilesDir(String(ctx.threadId));
        const apiKeyDoc = await ModelUserApiKey.findOne({ userId: ctx.userId });
        if (!apiKeyDoc) {
            return {
                success: false,
                action: 'list_workspace_files',
                resultSummary: 'User API key not found',
                error: 'api_key_missing',
            };
        }
        const apiKey = getApiKeyByObject(apiKeyDoc);
        const shell = getAgentShellConfig(apiKey);
        if (!shell) {
            return {
                success: false,
                action: 'list_workspace_files',
                resultSummary: 'Agent Workspace is not configured in Settings → API Keys',
                error: 'shell_not_configured',
            };
        }

        try {
            const shellRes = await axios.get(
                `${shell.baseUrl.replace(/\/+$/, '')}/api/shell-engine/file/list`,
                {
                    params: { relativeDir: agentShellDir, maxFiles: 500 },
                    timeout: 15_000,
                    headers: { 'X-API-Token': shell.token },
                    validateStatus: () => true,
                }
            );
            const entries = normalizeAgentShellListing({
                rawFiles:
                    shellRes.status === 200 &&
                    shellRes.data &&
                    Array.isArray((shellRes.data as { files?: unknown }).files)
                        ? (shellRes.data as { files: unknown[] }).files
                        : [],
                agentShellDir,
                limit: AGENT_SHELL_CONTEXT_FILE_LIMIT,
            });
            const listing = formatAgentShellListingForContext(entries, { maxChars: 7000 });

            await ModelAgentMemory.create({
                agentInstanceId: ctx.agentInstanceId,
                userId: ctx.userId,
                threadId: ctx.threadId,
                key: `workspace_files_${ctx.tickNumber}`,
                content: `Workspace ${agentShellDir}\n${listing}`.slice(0, 8000),
                memoryType: 'observation',
                createdAtUtc: new Date(),
                updatedAtUtc: new Date(),
            });

            await writeUpdate({
                agentInstanceId: ctx.agentInstanceId,
                userId: ctx.userId,
                threadId: ctx.threadId,
                updateType: 'workspace_list',
                message: `Listed workspace files: ${entries.length} (newest ${AGENT_SHELL_CONTEXT_FILE_LIMIT} max)`,
                goalId: ctx.currentGoal._id,
                tickNumber: ctx.tickNumber,
                payload: { filesCount: entries.length, dir: agentShellDir },
            });

            return {
                success: true,
                action: 'list_workspace_files',
                resultSummary: `Workspace files (${entries.length}): ${listing}`.slice(0, 2000),
                payload: { filesCount: entries.length, files: entries },
            };
        } catch (e) {
            return {
                success: false,
                action: 'list_workspace_files',
                resultSummary: e instanceof Error ? e.message : String(e),
                error: 'list_failed',
            };
        }
    },
};
