import { ModelAgentMemory } from '../../../../../../schema/schemaChatLlm/SchemaAgent/SchemaAgentMemory.schema';
import { writeMemorySchema } from '../agentToolSchemas';
import { AgentToolDefinition } from '../agentToolTypes';
import { writeUpdate } from '../../agentWork/agentWriteUpdate';

const MEMORY_TYPES = ['fact', 'observation', 'plan', 'result', 'other'] as const;

type MemoryType = (typeof MEMORY_TYPES)[number];

const isMemoryType = (value: unknown): value is MemoryType => {
    if (typeof value !== 'string') {
        return false;
    }
    return (MEMORY_TYPES as readonly string[]).includes(value);
};

export const writeMemoryTool: AgentToolDefinition = {
    name: 'write_memory',
    description: 'Save key-value memory observation or fact into persistent agent memory',
    schema: writeMemorySchema,
    execute: async (ctx, args) => {
        const memoryKey = typeof args.memoryKey === 'string' ? args.memoryKey : `mem_${ctx.tickNumber}`;
        const memoryContent = typeof args.memoryContent === 'string' ? args.memoryContent : String(args.message || '');
        const memoryType = isMemoryType(args.memoryType) ? args.memoryType : 'observation';

        if (memoryContent.trim()) {
            await ModelAgentMemory.create({
                agentInstanceId: ctx.agentInstanceId,
                userId: ctx.userId,
                threadId: ctx.threadId,
                key: memoryKey.slice(0, 120),
                content: memoryContent.slice(0, 8000),
                memoryType,
                createdAtUtc: new Date(),
                updatedAtUtc: new Date(),
            });

            await writeUpdate({
                agentInstanceId: ctx.agentInstanceId,
                userId: ctx.userId,
                threadId: ctx.threadId,
                updateType: 'memory_written',
                message: `Memory saved: ${memoryKey}`,
                goalId: ctx.currentGoal._id,
                tickNumber: ctx.tickNumber,
            });
        }

        return {
            success: true,
            action: 'write_memory',
            resultSummary: `Memory stored under key: ${memoryKey}`,
        };
    },
};
