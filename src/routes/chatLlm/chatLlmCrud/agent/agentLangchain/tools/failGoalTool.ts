import { ModelChatLlm } from '../../../../../../schema/schemaChatLlm/SchemaChatLlm.schema';
import { ModelAgentMemory } from '../../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentMemory.schema';
import { failGoalSchema } from '../agentToolSchemas';
import { AgentToolDefinition } from '../agentToolTypes';
import { writeUpdate } from '../../agentWork/agentWriteUpdate';

export const failGoalTool: AgentToolDefinition = {
    name: 'fail_goal',
    description: 'Mark current goal as failed with error reason',
    schema: failGoalSchema,
    execute: async (ctx, args) => {
        const goalResult = typeof args.goalResult === 'string' ? args.goalResult : String(args.reason || args.message || 'Failed');
        ctx.currentGoal.status = 'failed';
        ctx.currentGoal.result = goalResult.slice(0, 8000);
        ctx.currentGoal.completedAtUtc = new Date();
        ctx.currentGoal.updatedAtUtc = new Date();
        await ctx.currentGoal.save();

        await ModelAgentMemory.create({
            agentInstanceId: ctx.agentInstanceId,
            userId: ctx.userId,
            threadId: ctx.threadId,
            key: `goal_${ctx.currentGoal.orderIndex}_result`,
            content: ctx.currentGoal.result,
            memoryType: 'result',
            createdAtUtc: new Date(),
            updatedAtUtc: new Date(),
        });

        await writeUpdate({
            agentInstanceId: ctx.agentInstanceId,
            userId: ctx.userId,
            threadId: ctx.threadId,
            updateType: 'goal_failed',
            message: `Failed goal: ${ctx.currentGoal.title}`,
            goalId: ctx.currentGoal._id,
            tickNumber: ctx.tickNumber,
            payload: { result: ctx.currentGoal.result },
        });

        await ModelChatLlm.create({
            type: 'text',
            content: `Goal failed: ${ctx.currentGoal.title}\n\n${ctx.currentGoal.result || '(no details)'}`,
            userId: ctx.userId.toString(),
            threadId: ctx.threadId,
            isAi: true,
            tags: ['agent'],
            aiModelProvider: ctx.llmConfig?.provider || '',
            aiModelName: ctx.llmConfig?.model || '',
            createdAtUtc: new Date(),
            updatedAtUtc: new Date(),
        });

        return {
            success: false,
            action: 'fail_goal',
            resultSummary: `Goal failed: ${ctx.currentGoal.title}`,
            error: ctx.currentGoal.result,
        };
    },
};
