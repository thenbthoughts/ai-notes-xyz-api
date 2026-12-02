import mongoose from 'mongoose';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';

import { ModelAgentGoal } from '../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentGoal.schema';
import { ModelAgentInstance } from '../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentInstance.schema';
import { ModelAgentMemory } from '../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentMemory.schema';
import { ModelAgentUpdate } from '../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentUpdate.schema';
import { getLlmConfig } from '../../chatUtils/chatLlmGetLlmConfig';
import { AgentToolContext } from './agentToolTypes';
import { defaultAgentToolRegistry } from './agentToolRegistry';

export type AgentToolHaltReason = 'shell_consent_required' | 'agent_cancelled';

export type AgentToolHalt = {
    reason: AgentToolHaltReason | null;
};

const errorMessage = (err: unknown): string => {
    if (err instanceof Error) {
        return err.message;
    }
    return String(err);
};

const noteHalt = (halt: AgentToolHalt, reason: AgentToolHaltReason): void => {
    if (!halt.reason) {
        halt.reason = reason;
    }
};

/**
 * Wrap registry tools (except noop) as LangChain tools.
 * Each call reloads the instance and stops when it is no longer pending.
 */
export const buildLangchainTools = (params: {
    agentInstanceId: mongoose.Types.ObjectId;
    halt: AgentToolHalt;
}) => {
    const { agentInstanceId, halt } = params;
    const defs = defaultAgentToolRegistry.getAllTools().filter((item) => {
        return item.name !== 'noop';
    });

    return defs.map((def) => {
        return tool(
            async (args) => {
                const fresh = await ModelAgentInstance.findById(agentInstanceId).select('status userId threadId tickCount');
                if (!fresh || fresh.status !== 'pending') {
                    noteHalt(halt, 'agent_cancelled');
                    throw new Error('agent_cancelled');
                }

                const goal = await ModelAgentGoal.findOne({
                    agentInstanceId,
                    status: { $in: ['pending', 'in_progress'] },
                }).sort({ orderIndex: 1, createdAtUtc: 1 });
                if (!goal) {
                    return 'No current goal.';
                }

                const [memories, recentUpdates, llmConfig] = await Promise.all([
                    ModelAgentMemory.find({ agentInstanceId }).sort({ createdAtUtc: -1 }).limit(25),
                    ModelAgentUpdate.find({ agentInstanceId }).sort({ createdAtUtc: -1 }).limit(12),
                    getLlmConfig({ threadId: fresh.threadId }),
                ]);

                const ctx: AgentToolContext = {
                    agentInstanceId,
                    userId: fresh.userId,
                    threadId: fresh.threadId,
                    currentGoal: goal,
                    memories,
                    recentUpdates,
                    tickNumber: fresh.tickCount || 0,
                    llmConfig,
                    logCtx: {
                        agentInstanceId,
                        userId: fresh.userId,
                        threadId: fresh.threadId,
                        goalId: goal._id as mongoose.Types.ObjectId,
                        tickNumber: fresh.tickCount || 0,
                    },
                };

                try {
                    const result = await def.execute(ctx, args as Record<string, unknown>);
                    if (result.error === 'shell_consent_required') {
                        noteHalt(halt, 'shell_consent_required');
                        throw new Error('shell_consent_required');
                    }
                    return JSON.stringify({
                        success: result.success,
                        action: result.action,
                        resultSummary: result.resultSummary,
                        error: result.error || '',
                    });
                } catch (err) {
                    const message = errorMessage(err);
                    if (message === 'shell_consent_required' || message === 'agent_cancelled') {
                        if (message === 'shell_consent_required') {
                            noteHalt(halt, 'shell_consent_required');
                        }
                        if (message === 'agent_cancelled') {
                            noteHalt(halt, 'agent_cancelled');
                        }
                        throw err;
                    }
                    return `Tool error: ${message}`;
                }
            },
            {
                name: def.name,
                description: def.description,
                schema: def.schema as z.ZodObject,
            }
        );
    });
};
