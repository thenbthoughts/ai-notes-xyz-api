import { ModelChatLlm } from '../../../../../../schema/schemaChatLlm/SchemaChatLlm.schema';
import { postMessageSchema } from '../agentToolSchemas';
import { AgentToolDefinition } from '../agentToolTypes';
import { writeUpdate } from '../../agentWork/agentWriteUpdate';

export const postMessageTool: AgentToolDefinition = {
    name: 'post_message',
    description: 'Post a progress update or text message directly to the chat thread',
    schema: postMessageSchema,
    execute: async (ctx, args) => {
        const msg = typeof args.message === 'string' ? args.message.trim() : String(args.goalResult || '').trim();
        if (msg) {
            await ModelChatLlm.create({
                type: 'text',
                content: msg,
                userId: ctx.userId.toString(),
                threadId: ctx.threadId,
                isAi: true,
                tags: ['agent'],
                aiModelProvider: ctx.llmConfig?.provider || '',
                aiModelName: ctx.llmConfig?.model || '',
                createdAtUtc: new Date(),
                updatedAtUtc: new Date(),
            });
            await writeUpdate({
                agentInstanceId: ctx.agentInstanceId,
                userId: ctx.userId,
                threadId: ctx.threadId,
                updateType: 'message',
                message: msg.slice(0, 500),
                goalId: ctx.currentGoal._id,
                tickNumber: ctx.tickNumber,
            });
        }
        return {
            success: true,
            action: 'post_message',
            resultSummary: 'Message posted to thread',
        };
    },
};
